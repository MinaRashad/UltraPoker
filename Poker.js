/**
 * Shared state for game implementations built on the generic deck engine.
 */
class Game {
    constructor() {
        /** @type {string[]} */
        this.players = [];
        /** @type {number} */
        this.currentPlayerIndex = 0;
        /** @type {number[]} */
        this.deck = [];
        /** @type {string[]} */
        this.communityCards = [];
        /** @type {number} */
        this.pot = 0;
        /** @type {number} */
        this.currentBet = 0;
        /** @type {number} 0: pre-flop, 1: flop, 2: turn, 3: river. */
        this.round = 0; // 0: Pre-flop, 1: Flop, 2: Turn, 3: River
    }
}

/**
 * @typedef {Object} PokerMessage
 * @property {string} [action]
 * @property {string} [requestId]
 * @property {string} [deckId]
 * @property {string|null} [ownerId]
 * @property {"private"|"public"} [visibility]
 * @property {number} [dealPosition]
 * @property {number} [key]
 */

/**
 * A request to one peer for its card key at one deal position.
 * @typedef {Object} CardKeyRequest
 * @property {string} peerId
 * @property {string} deckId
 * @property {number} dealPosition
 * @property {string|null} ownerId
 * @property {"private"|"public"} visibility
 */

/**
 * @typedef {Object} DecryptedCard
 * @property {number} cardId Numeric index into the engine's card definitions.
 * @property {string} card Human-readable card label.
 * @property {string|null} ownerId Player who owns this private card, or null for public cards.
 * @property {"private"|"public"} visibility
 * @property {number} dealPosition Position in the final encrypted deck.
 */

/**
 * @typedef {Object} PendingCardRequest
 * @property {string} peerId
 * @property {string} deckId
 * @property {number} dealPosition
 * @property {(key: number) => void} resolve
 * @property {(error: Error) => void} reject
 * @property {ReturnType<typeof setTimeout>} timer
 */

/**
 * Minimum connection-manager API required by Poker.
 * @typedef {Object} PokerConnectionManager
 * @property {string} id
 * @property {(gameName: string, handler: (message: PokerMessage, from: string) => void|Promise<void>) => void} registerGameHandler
 * @property {(peerId: string, gameName: string, payload: Object) => void} sendGameMessage
 * @property {(reason: string) => void} leaveGame
 */

class Poker extends Game {
    /**
     * Connect game-level rules to the transport and generic deck engine.
     * @param {PokerConnectionManager} connectionManager
     * @param {P2PEngine} engine
     */
    constructor(connectionManager, engine) {
        super();
        /** @type {PokerConnectionManager} */
        this.connectionManager = connectionManager;
        /** @type {P2PEngine} */
        this.engine = engine;
        /** @type {string[]|null} */
        this.order = null;
        /** @type {Map<string, PendingCardRequest>} */
        this.pendingCardRequests = new Map();
        /** @type {number} */
        this.cardRequestCounter = 0;
        /** @type {boolean} */
        this.hasLeftGame = false;
        /** @type {boolean} This peer has reached the showdown in the shared action sequence. */
        this.showdownOpen = false;
        /** @type {Object|null} Locally replayed shared betting state. */
        this.gameState = null;
        this.onGameState = null;
        this.onPlayerAction = null;
        this.onChatMessage = null;
        this.onNextHandReady = null;
        this.onNewHand = null;
        this.nextHandReady = new Set();
        this.nextHandReadyRevision = null;
        this.chatMessageCounter = 0;
        this.receivedChatMessages = new Set();
        /** @type {((entry: Object) => void)|null} */
        this.onCardLog = null;

        engine.attachConnectionManager(connectionManager);
        connectionManager.registerGameHandler("Poker", (message, from) =>
            this.receiveGameMessage(message, from)
        );
    }

    /**
     * Set the shared dealing order and ensure it agrees with the deck ceremony.
     * @param {string[]} order
     * @returns {void}
     */
    setPlayers(order) {
        this.engine.validateOrder(order);
        if (this.engine.order &&
            JSON.stringify(order) !== JSON.stringify(this.engine.order)) {
            throw new Error("Poker player order must match the encrypted deck order.");
        }
        this.order = [...order];
        this.players = [...order];
    }

    /** Open this peer's reveal gate after replay reaches showdown. */
    openShowdown() {
        this.showdownOpen = true;
    }

    /** Only live players' hole cards become public, and only during showdown. */
    canRevealAtShowdown(ownerId) {
        if (!this.showdownOpen || !this.order || this.gameState?.phase !== "showdown") {
            return false;
        }
        const ownerIndex = this.order.indexOf(ownerId);
        return ownerIndex >= 0 && Array.isArray(this.gameState.folded) &&
            this.gameState.folded[ownerIndex] === false;
    }

    /** Tell the room owner this peer has finished resolving the current hand. */
    notifyNextHandReady(revision) {
        if (!this.order || this.connectionManager.id === this.order[0] ||
            this.gameState?.phase !== "finished" || this.gameState.revision !== revision ||
            this.nextHandReadyRevision === revision) return;
        this.nextHandReadyRevision = revision;
        this.connectionManager.sendGameMessage(this.order[0], "Poker", {
            action: "next_hand_ready", revision,
        });
    }

    /** Start the next deck ceremony after every peer has resolved the hand. */
    beginNextHand() {
        if (!this.order || this.connectionManager.id !== this.order[0] ||
            this.gameState?.phase !== "finished" ||
            !this.order.every((peerId) => this.nextHandReady.has(peerId))) {
            throw new Error("Wait until every player is ready for the next hand.");
        }
        for (const peerId of this.order.slice(1)) {
            this.connectionManager.sendGameMessage(peerId, "Poker", { action: "new_hand" });
        }
        this.resetForNextHand();
    }

    /** Reset local gameplay state after the owner announces a fresh hand. */
    resetForNextHand() {
        this.gameState = null;
        this.showdownOpen = false;
        this.nextHandReady.clear();
        this.nextHandReadyRevision = null;
        if (typeof this.onNewHand === "function") this.onNewHand();
    }

    /** Apply this peer's move locally and send the same sequenced move to every peer. */
    submitAction(move, amount = 0) {
        if (!this.order) throw new Error("Poker players have not been set.");
        if (!this.gameState || this.gameState.currentPlayer !== this.connectionManager.id) {
            throw new Error("It is not your turn.");
        }
        const action = {
            playerId: this.connectionManager.id,
            move,
            amount,
            revision: this.gameState.revision + 1,
        };
        for (const peerId of this.order) {
            if (peerId === this.connectionManager.id) continue;
            this.connectionManager.sendGameMessage(peerId, "Poker", {
                action: "player_action", move, amount, revision: action.revision,
            });
        }
        // Send the action first so peers process the turn transition before any
        // follow-up requests (notably the simultaneous showdown card reveals).
        if (typeof this.onPlayerAction === "function") this.onPlayerAction(action);
    }

    /** Broadcast a plain-text room chat message directly to every connected peer. */
    sendChatMessage(text) {
        const message = typeof text === "string" ? text.trim() : "";
        if (!message || message.length > 500) {
            throw new TypeError("Chat messages must contain 1 to 500 characters.");
        }
        const chatId = `${this.connectionManager.id}-${Date.now()}-${++this.chatMessageCounter}`;
        this.receivedChatMessages.add(chatId);
        if (this.receivedChatMessages.size > 500) {
            this.receivedChatMessages.delete(this.receivedChatMessages.values().next().value);
        }
        this.onChatMessage?.({ peerId: this.connectionManager.id, text: message });
        for (const peerId of new Set(this.connectionManager.peer_ids)) {
            if (peerId === this.connectionManager.id ||
                !this.connectionManager.peerConnections[peerId]?.open) continue;
            this.connectionManager.sendGameMessage(peerId, "Poker", {
                action: "chat_message", chatId, text: message,
            });
        }
    }

    /**
     * In the prototype's two-round deal, each player's first card is dealt
     * before the second round begins. Positions after those private cards are
     * treated as public/community cards.
     * @param {number} dealPosition
     * @returns {string|null} The owning player ID, or null for a public card.
     */
    getCardOwner(dealPosition) {
        if (!this.order) {
            throw new Error("Poker players have not been set.");
        }
        if (!Number.isInteger(dealPosition) ||
            dealPosition < 0 || dealPosition >= this.engine.EncryptedDeck.length) {
            throw new RangeError("Card position is outside the encrypted deck.");
        }

        const privateCardCount = this.order.length * 2;
        return dealPosition < privateCardCount
            ? this.order[dealPosition % this.order.length]
            : null;
    }

    /**
     * Reveal one card by collecting every peer's card key for its position and
     * removing them locally. Peers hand out a key only when the requester may
     * see that card: its owner for a hole card, anyone for a public card.
     * @param {number} dealPosition
     * @returns {Promise<DecryptedCard>}
     */
    async requestCard(dealPosition, { revealAtShowdown = false } = {}) {
        if (this.hasLeftGame) {
            throw new Error("You have left the game.");
        }
        if (!this.engine.deckReady || !this.order) {
            throw new Error("The encrypted deck and player order must be ready.");
        }

        const ownerId = this.getCardOwner(dealPosition);
        if (revealAtShowdown && !this.canRevealAtShowdown(ownerId)) {
            throw new Error("Only active players' cards can be revealed during showdown.");
        }
        const visibility = ownerId === null || revealAtShowdown ? "public" : "private";
        if (ownerId !== null && !revealAtShowdown && ownerId !== this.connectionManager.id) {
            throw new Error("You may only request your own private cards.");
        }

        const deckId = this.engine.deckId;
        try {
            // The cipher is commutative, so keys can be collected in parallel and
            // removed in any order.
            const keys = await Promise.all(this.order.map((peerId) =>
                peerId === this.connectionManager.id
                    ? this.engine.getCardKey(dealPosition)
                    : this.requestKeyFromPeer({ peerId, deckId, dealPosition, ownerId, visibility })
            ));
            if (this.engine.deckId !== deckId) {
                throw new Error("A new deck was dealt while this card was being revealed.");
            }
            const cardId = this.engine.revealCard(dealPosition, keys);
            this.logCardMessage("CARD REVEALED", { dealPosition, visibility });
            return {
                cardId,
                card: this.engine.cardDefinitions[cardId],
                ownerId,
                visibility,
                dealPosition,
            };
        } catch (error) {
            const details = error instanceof Error ? error.message : String(error);
            const reason =
                `Card decryption failed; leaving the game because this may indicate a dishonest node. ${details}`;
            this.leaveGame(reason);
            throw new Error(reason);
        }
    }

    /**
     * Leave the peer game after a card cannot be decrypted reliably.
     * @param {string} reason
     * @returns {void}
     */
    leaveGame(reason) {
        if (this.hasLeftGame) return;
        this.hasLeftGame = true;
        this.players = [];
        this.order = null;

        for (const pending of this.pendingCardRequests.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error("You have left the game."));
        }
        this.pendingCardRequests.clear();
        this.connectionManager.leaveGame(reason);
    }

    /**
     * Ask one peer for its card key at a deal position and resolve when the key
     * arrives. A timeout rejects the request.
     * @param {CardKeyRequest} request
     * @returns {Promise<number>}
     */
    requestKeyFromPeer({ peerId, deckId, dealPosition, ownerId, visibility }) {
        const requestId =
            `${this.connectionManager.id}-${Date.now()}-${++this.cardRequestCounter}`;
        const message = {
            action: "card_key_request", requestId, deckId, dealPosition, ownerId, visibility,
        };

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingCardRequests.delete(requestId);
                reject(new Error(`Timed out waiting for ${peerId} to send a card key.`));
            }, 10000);

            this.pendingCardRequests.set(requestId, {
                peerId,
                deckId,
                dealPosition,
                resolve,
                reject,
                timer,
            });
            try {
                this.logCardMessage("SEND KEY REQUEST", {
                    to: peerId, requestId, dealPosition, visibility,
                });
                this.connectionManager.sendGameMessage(peerId, "Poker", message);
            } catch (error) {
                clearTimeout(timer);
                this.pendingCardRequests.delete(requestId);
                reject(error);
            }
        });
    }

    /**
     * Route an incoming Poker protocol message to its request or response handler.
     * @param {PokerMessage} message
     * @param {string} from
     * @returns {Promise<void>}
     */
    async receiveGameMessage(message, from) {
        if (!message || typeof message.action !== "string") {
            throw new TypeError("Poker message must include an action.");
        }
        if (message.action === "card_key_request") {
            this.handleKeyRequest(message, from);
        } else if (message.action === "card_key") {
            this.handleKeyResult(message, from);
        } else if (message.action === "player_action") {
            if (!this.order || !this.order.includes(from) || typeof message.move !== "string" ||
                !Number.isInteger(message.revision)) {
                throw new Error("Invalid player action.");
            }
            if (typeof this.onPlayerAction === "function") {
                this.onPlayerAction({ playerId: from, move: message.move,
                    amount: message.amount, revision: message.revision });
            }
        } else if (message.action === "chat_message") {
            if (!this.connectionManager.peer_ids.includes(from) ||
                typeof message.chatId !== "string" ||
                typeof message.text !== "string" || message.text.length < 1 || message.text.length > 500) {
                throw new Error("Invalid chat message.");
            }
            if (this.receivedChatMessages.has(message.chatId)) return;
            this.receivedChatMessages.add(message.chatId);
            if (this.receivedChatMessages.size > 500) {
                this.receivedChatMessages.delete(this.receivedChatMessages.values().next().value);
            }
            this.onChatMessage?.({ peerId: from, text: message.text });
        } else if (message.action === "next_hand_ready") {
            if (!this.order || this.connectionManager.id !== this.order[0] ||
                !this.order.includes(from) ||
                !["showdown", "finished"].includes(this.gameState?.phase) ||
                message.revision !== this.gameState.revision) {
                throw new Error("Invalid next-hand readiness message.");
            }
            this.nextHandReady.add(from);
            this.onNextHandReady?.(from);
        } else if (message.action === "new_hand") {
            if (!this.order || from !== this.order[0] || this.gameState?.phase !== "finished") {
                throw new Error("A new hand can only be started by the room owner after a hand ends.");
            }
            this.resetForNextHand();
        } else {
            throw new Error(`Unknown Poker message action: ${message.action}`);
        }
    }

    /**
     * Send this peer's card key for one position, but only to a player allowed
     * to see that card. The request names a position, not a value, so there is
     * nothing for the requester to forge.
     * @param {PokerMessage} message
     * @param {string} from
     * @returns {void}
     */
    handleKeyRequest(message, from) {
        if (!this.engine.deckReady || !this.order) {
            throw new Error("Cannot hand out card keys before the final deck is ready.");
        }
        this.logCardMessage("RECEIVE KEY REQUEST", {
            from,
            requestId: message.requestId,
            dealPosition: message.dealPosition,
            visibility: message.visibility,
        });

        const ownerId = this.getCardOwner(message.dealPosition);
        const showdownReveal = ownerId !== null && message.visibility === "public" &&
            this.canRevealAtShowdown(ownerId);
        const expectedVisibility = ownerId === null || showdownReveal ? "public" : "private";
        if (typeof message.requestId !== "string" ||
            message.deckId !== this.engine.deckId ||
            from === this.connectionManager.id || !this.order.includes(from) ||
            message.ownerId !== ownerId || message.visibility !== expectedVisibility ||
            (expectedVisibility === "private" && from !== ownerId)) {
            throw new Error("Poker card-key request is not authorized.");
        }

        this.connectionManager.sendGameMessage(from, "Poker", {
            action: "card_key",
            requestId: message.requestId,
            deckId: message.deckId,
            dealPosition: message.dealPosition,
            key: this.engine.getCardKey(message.dealPosition),
        });
        this.logCardMessage("SEND CARD KEY", {
            to: from,
            requestId: message.requestId,
            dealPosition: message.dealPosition,
        });
    }

    /**
     * Match a card key to its outstanding request and resolve it.
     * @param {PokerMessage} message
     * @param {string} from
     * @returns {void}
     */
    handleKeyResult(message, from) {
        this.logCardMessage("RECEIVE CARD KEY", {
            from,
            requestId: message.requestId,
            dealPosition: message.dealPosition,
        });
        const pending = this.pendingCardRequests.get(message.requestId);
        if (!pending || pending.peerId !== from ||
            message.deckId !== pending.deckId || message.dealPosition !== pending.dealPosition ||
            !P2PEngine.cipher.isKey(message.key)) {
            throw new Error("Unexpected or invalid Poker card key.");
        }

        clearTimeout(pending.timer);
        this.pendingCardRequests.delete(message.requestId);
        pending.resolve(message.key);
    }

    /**
     * Emit a card-protocol event to the optional UI/test logger.
     * @param {string} action
     * @param {Object} details
     * @returns {void}
     */
    logCardMessage(action, details) {
        const entry = {
            action,
            peerId: this.connectionManager.id,
            ...details,
        };
        if (typeof this.onCardLog === "function") {
            this.onCardLog(entry);
        }
    }
}
