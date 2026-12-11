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
        this.round = 0;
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
 * @property {string} [keyOf] Whose card key is requested; defaults to the receiver.
 * @property {number} [key]
 * @property {number} [share]
 * @property {string} [peerId]
 */

/**
 * @typedef {Object} CardRequest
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
 * @typedef {Object} PendingRequest
 * @property {string} peerId
 * @property {string} deckId
 * @property {number} dealPosition
 * @property {string} expects Response action this request waits for.
 * @property {(message: PokerMessage) => void} resolve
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
 * @property {(listener: (peerId: string) => void) => void} [onPeerDisconnected]
 * @property {Record<string, {open: boolean}>} [peerConnections]
 */

class Poker extends Game {
    /** How long to wait for a request to be answered. */
    static REQUEST_TIMEOUT_MS = 10000;
    /** How long to wait for the table to agree that an unreachable player has left. */
    static DEPARTURE_WAIT_MS = 20000;
    /** Community cards in Texas Hold'em; their keys are backed up with key shares. */
    static BOARD_CARDS = 5;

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
        /** @type {string[]|null} Seat order of the current deck; never reordered. */
        this.order = null;
        /** @type {Map<string, PendingRequest>} */
        this.pendingRequests = new Map();
        /** @type {number} */
        this.requestCounter = 0;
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
        /** @type {((peerId: string) => void)|null} A player was agreed to have left. */
        this.onPlayerDeparted = null;
        /** @type {((leaderId: string|null) => void)|null} The leader left; another player took over. */
        this.onLeaderChanged = null;
        /** @type {((reason: string) => void)|null} The current hand cannot continue. */
        this.onHandCancelled = null;
        this.nextHandReady = new Set();
        /** @type {string|null} Leader and deck this peer last reported ready to. */
        this.nextHandReadySentTo = null;
        this.chatMessageCounter = 0;
        this.receivedChatMessages = new Set();
        /** @type {((entry: Object) => void)|null} */
        this.onCardLog = null;

        // Per-deck state for surviving players who leave mid-hand.
        /** @type {Set<string>} Players the table agreed have left this deck. */
        this.departed = new Set();
        /** @type {Map<string, Set<string>>} Suspected player → players who lost them. */
        this.leaveVotes = new Map();
        /** @type {Map<string, Record<number, number>>} Key owner → position → my share of their key. */
        this.keyShares = new Map();
        /** @type {Map<number, number[]>} My hole-card position → every player's key, in seat order. */
        this.heldKeys = new Map();
        /** @type {Map<string, number>} "player:position" → key rebuilt for a departed player. */
        this.recoveredKeys = new Map();
        /** @type {string|null} Deck ID of a cancelled hand. */
        this.cancelledDeckId = null;
        /** @type {boolean} A new hand was announced but its deck has not arrived. */
        this.awaitingDeck = false;
        /** @type {Set<() => void>} Callbacks re-checked on a departure or when showdown opens. */
        this.waiters = new Set();
        /** @type {Set<string>} Players out of chips. Kept across hands: they only watch. */
        this.eliminated = new Set();

        engine.attachConnectionManager(connectionManager);
        engine.addDeckListener(({ stage }) => this.handleDeckStage(stage));
        connectionManager.registerGameHandler("Poker", (message, from) =>
            this.receiveGameMessage(message, from)
        );
        connectionManager.onPeerDisconnected?.((peerId) => this.reportDisconnect(peerId));
    }

    // ------------------------------------------------------------------ table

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

    /** @returns {string} */
    get me() {
        return this.connectionManager.id;
    }

    /** Players still at the table, in seat order. @returns {string[]} */
    get liveOrder() {
        return this.order ? this.order.filter((peerId) => !this.departed.has(peerId)) : [];
    }

    /** Players still at the table who have chips, in seat order: the next hand's seats. @returns {string[]} */
    get seated() {
        return this.liveOrder.filter((peerId) => !this.eliminated.has(peerId));
    }

    /** Spectators of the current deck: players who ran out of chips and stayed. @returns {string[]} */
    get spectators() {
        return this.engine.observers;
    }

    /** Whether this peer only watches the current hand. @returns {boolean} */
    get isSpectator() {
        return this.engine.isObserver;
    }

    /**
     * The leader starts each deck ceremony and the next hand. It is simply the
     * first seat still at the table with chips, so when the leader leaves or
     * runs out of chips every peer agrees on the successor without a message,
     * and the seat order is kept.
     * @returns {string|null}
     */
    get leaderId() {
        return this.seated[0] ?? null;
    }

    /**
     * Mark players who ran out of chips. Every peer replays the same hand, so
     * every peer eliminates the same players. They are left out of every
     * later deck and may stay as spectators.
     * @param {string[]} peerIds
     */
    eliminate(peerIds) {
        for (const peerId of peerIds) this.eliminated.add(peerId);
    }

    /**
     * Shares needed to rebuild a key: a majority of the seats this deck was
     * dealt to, n // 2 + 1.
     * @returns {number}
     */
    get threshold() {
        return this.order ? Math.floor(this.order.length / 2) + 1 : Infinity;
    }

    /** Deal positions of the community cards. @returns {number[]} */
    boardPositions() {
        const start = this.order.length * 2;
        const count = Math.max(0, Math.min(Poker.BOARD_CARDS, this.engine.cardDefinitions.length - start));
        return Array.from({ length: count }, (_, index) => start + index);
    }

    /** @param {string} peerId @returns {boolean} */
    isConnected(peerId) {
        const connections = this.connectionManager.peerConnections;
        return !connections || Boolean(connections[peerId]?.open);
    }

    /**
     * Send a Poker message, ignoring peers that are no longer reachable.
     * @returns {boolean} Whether the message was handed to the transport.
     */
    sendTo(peerId, payload) {
        try {
            this.connectionManager.sendGameMessage(peerId, "Poker", payload);
            return true;
        } catch {
            return false;
        }
    }

    /** Send a Poker message to every other player still at the table, and to spectators. */
    broadcast(payload) {
        for (const peerId of [...this.liveOrder, ...this.spectators]) {
            if (peerId !== this.me) this.sendTo(peerId, payload);
        }
    }

    /**
     * React to the engine: a new deck means a new seat order and fresh
     * per-deck state; a finished deck means it is time to hand out key shares.
     * @param {string} stage
     * @returns {void}
     */
    handleDeckStage(stage) {
        if (stage === "new-deck") {
            this.order = [...this.engine.order];
            this.players = [...this.engine.order];
            this.departed.clear();
            this.leaveVotes.clear();
            this.keyShares.clear();
            this.heldKeys.clear();
            this.recoveredKeys.clear();
            this.cancelledDeckId = null;
            this.awaitingDeck = false;
            // Someone already unreachable would stall the new ceremony: vote again.
            for (const peerId of this.order) {
                if (peerId !== this.me && !this.isConnected(peerId)) this.reportDisconnect(peerId);
            }
        } else if (stage === "fully-encrypted") {
            this.distributeKeyShares();
        }
    }

    /** Open this peer's reveal gate after replay reaches showdown. */
    openShowdown() {
        this.showdownOpen = true;
        this.notifyWaiters();
    }

    /**
     * Only hole cards of players still in the hand become public, and only
     * once this peer's own replay has reached the showdown. Requests keep
     * being answered after this peer finishes its showdown, since slower
     * players may still be revealing.
     */
    canRevealAtShowdown(ownerId) {
        if (!this.showdownOpen || !this.order ||
            !["showdown", "finished"].includes(this.gameState?.phase) ||
            this.departed.has(ownerId)) {
            return false;
        }
        const ownerIndex = this.order.indexOf(ownerId);
        return ownerIndex >= 0 && Array.isArray(this.gameState.folded) &&
            this.gameState.folded[ownerIndex] === false;
    }

    // -------------------------------------------------------------- next hand

    /**
     * Tell the leader this peer has finished resolving the current hand.
     * Sent again if the leader changes.
     * @returns {void}
     */
    notifyNextHandReady() {
        const leader = this.leaderId;
        const deckId = this.engine.deckId;
        const target = `${leader}:${deckId}`;
        if (!leader || leader === this.me || !this.seated.includes(this.me) ||
            this.gameState?.phase !== "finished" ||
            this.nextHandReadySentTo === target) return;
        if (this.sendTo(leader, { action: "next_hand_ready", deckId })) {
            this.nextHandReadySentTo = target;
        }
    }

    /**
     * Start the next hand once every remaining player is ready. Returns the
     * new seat order and spectators for the leader to start the next deck
     * ceremony with: players who left or ran out of chips are dropped, the
     * rest keep their order, and eliminated players still connected watch.
     * @returns {{order: string[], observers: string[]}}
     */
    beginNextHand() {
        const order = this.seated;
        if (this.leaderId !== this.me || this.gameState?.phase !== "finished" || order.length < 2 ||
            !order.every((peerId) => peerId === this.me || this.nextHandReady.has(peerId))) {
            throw new Error("Wait until every player is ready for the next hand.");
        }
        const observers = [...new Set([...this.spectators, ...this.liveOrder])]
            .filter((peerId) => this.eliminated.has(peerId) && this.isConnected(peerId));
        for (const peerId of [...order, ...observers]) {
            if (peerId !== this.me) this.sendTo(peerId, { action: "new_hand" });
        }
        this.resetForNextHand();
        return { order, observers };
    }

    /** Reset local gameplay state when a fresh hand is announced. */
    resetForNextHand() {
        this.gameState = null;
        this.awaitingDeck = true;
        this.showdownOpen = false;
        this.nextHandReady.clear();
        this.nextHandReadySentTo = null;
        if (typeof this.onNewHand === "function") this.onNewHand();
    }

    // ----------------------------------------------------------------- moves

    /** Apply this peer's move locally and send the same sequenced move to every peer. */
    submitAction(move, amount = 0) {
        if (!this.order) throw new Error("Poker players have not been set.");
        if (!this.gameState || this.gameState.currentPlayer !== this.me) {
            throw new Error("It is not your turn.");
        }
        const action = { playerId: this.me, move, amount, revision: this.gameState.revision + 1 };
        // Send the action first so peers process the turn transition before any
        // follow-up requests (notably the simultaneous showdown card reveals).
        this.broadcast({ action: "player_action", move, amount, revision: action.revision });
        if (typeof this.onPlayerAction === "function") this.onPlayerAction(action);
    }

    /** Broadcast a plain-text room chat message directly to every connected peer. */
    sendChatMessage(text) {
        const message = typeof text === "string" ? text.trim() : "";
        if (!message || message.length > 500) {
            throw new TypeError("Chat messages must contain 1 to 500 characters.");
        }
        const chatId = `${this.me}-${Date.now()}-${++this.chatMessageCounter}`;
        this.rememberChat(chatId);
        this.onChatMessage?.({ peerId: this.me, text: message });
        for (const peerId of new Set(this.connectionManager.peer_ids)) {
            if (peerId === this.me || !this.connectionManager.peerConnections[peerId]?.open) continue;
            this.sendTo(peerId, { action: "chat_message", chatId, text: message });
        }
    }

    /** @param {string} chatId */
    rememberChat(chatId) {
        this.receivedChatMessages.add(chatId);
        if (this.receivedChatMessages.size > 500) {
            this.receivedChatMessages.delete(this.receivedChatMessages.values().next().value);
        }
    }

    // ------------------------------------------------------------------ cards

    /**
     * Each player's first card is dealt before the second round begins.
     * Positions after those private cards are public/community cards.
     * @param {number} dealPosition
     * @returns {string|null} The owning player ID, or null for a public card.
     */
    getCardOwner(dealPosition) {
        if (!this.order) {
            throw new Error("Poker players have not been set.");
        }
        if (!Number.isInteger(dealPosition) ||
            dealPosition < 0 || dealPosition >= this.engine.cardDefinitions.length) {
            throw new RangeError("Card position is outside the encrypted deck.");
        }
        const privateCardCount = this.order.length * 2;
        return dealPosition < privateCardCount
            ? this.order[dealPosition % this.order.length]
            : null;
    }

    /**
     * Reveal one card by collecting every player's card key for its position
     * and removing them locally. Peers hand out a key only when the requester
     * may see that card: its owner for a hole card, anyone for a public card.
     * Keys of players who left are rebuilt from key shares (community cards)
     * or handed over by the card's owner (hole cards at showdown).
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
        if (this.cancelledDeckId === this.engine.deckId) {
            throw new Error("This hand was cancelled.");
        }

        const ownerId = this.getCardOwner(dealPosition);
        if (revealAtShowdown && !this.canRevealAtShowdown(ownerId)) {
            throw new Error("Only active players' cards can be revealed during showdown.");
        }
        const visibility = ownerId === null || revealAtShowdown ? "public" : "private";
        if (ownerId !== null && !revealAtShowdown && ownerId !== this.me) {
            throw new Error("You may only request your own private cards.");
        }

        const request = { deckId: this.engine.deckId, dealPosition, ownerId, visibility };
        let usedRebuiltKey = false;
        // The cipher is commutative, so keys can be collected in parallel and
        // removed in any order.
        const keys = await Promise.all(this.order.map(async (peerId) => {
            if (peerId === this.me) return this.engine.getCardKey(dealPosition);
            if (!this.departed.has(peerId)) {
                try {
                    return await this.requestKeyFromPeer(peerId, request);
                } catch (error) {
                    // Unreachable is not the same as dishonest: wait for the
                    // table to agree the player has left, then work around them.
                    if (this.cancelledDeckId === request.deckId) throw error;
                    if (!(await this.waitFor(() => this.departed.has(peerId), Poker.DEPARTURE_WAIT_MS))) {
                        // Gone, but too few players are left to agree on it (a majority
                        // of the seats is needed). This side cannot finish the hand.
                        if (!this.isConnected(peerId)) {
                            this.cancelHand("Lost contact with too many players to finish the hand.");
                        }
                        throw error;
                    }
                }
            }
            usedRebuiltKey = true;
            return this.keyOfDepartedPlayer(peerId, request);
        }));
        if (this.engine.deckId !== request.deckId) {
            throw new Error("A new deck was dealt while this card was being revealed.");
        }

        let cardId;
        try {
            cardId = this.engine.revealCard(dealPosition, keys);
        } catch (error) {
            const details = error instanceof Error ? error.message : String(error);
            if (usedRebuiltKey) {
                // A departed player's key was wrong: their shares or the card
                // owner were dishonest. The hand cannot continue fairly.
                this.cancelHand("A rebuilt key for a player who left did not open its card.");
                throw new Error(`Card decryption failed with a rebuilt key. ${details}`);
            }
            const reason =
                `Card decryption failed; leaving the game because this may indicate a dishonest node. ${details}`;
            this.leaveGame(reason);
            throw new Error(reason);
        }
        if (ownerId === this.me && !revealAtShowdown) {
            // Keep every key for my hole cards: if a player leaves, I can still
            // show these cards at showdown by handing over their key.
            this.heldKeys.set(dealPosition, keys);
        }
        this.logCardMessage("CARD REVEALED", { dealPosition, visibility });
        return {
            cardId,
            card: this.engine.cardDefinitions[cardId],
            ownerId,
            visibility,
            dealPosition,
        };
    }

    /**
     * The key of a player who left, for one card.
     * @param {string} peerId The departed player.
     * @param {CardRequest} request
     * @returns {Promise<number>}
     */
    async keyOfDepartedPlayer(peerId, request) {
        const cacheKey = `${peerId}:${request.dealPosition}`;
        if (this.recoveredKeys.has(cacheKey)) return this.recoveredKeys.get(cacheKey);

        let key;
        if (request.ownerId === null) {
            key = await this.rebuildKey(peerId, request.dealPosition);
        } else if (request.ownerId === this.me) {
            const held = this.heldKeys.get(request.dealPosition);
            if (!held) {
                this.cancelHand("A player left before everyone had received their cards.");
                throw new Error("A player left before handing over their key for your card.");
            }
            key = held[this.order.indexOf(peerId)];
        } else {
            // The owner received this key when they drew the card.
            key = await this.requestKeyFromPeer(request.ownerId, { ...request, keyOf: peerId });
        }
        this.recoveredKeys.set(cacheKey, key);
        return key;
    }

    /**
     * Rebuild a departed player's key for a community card from the shares
     * the remaining players hold.
     * @param {string} departedId
     * @param {number} dealPosition
     * @returns {Promise<number>}
     */
    async rebuildKey(departedId, dealPosition) {
        const share = (peerId, y) => ({ x: this.order.indexOf(peerId) + 1, y });
        const holders = this.liveOrder.filter((peerId) => peerId !== this.me && peerId !== departedId);
        const responses = await Promise.allSettled(holders.map((peerId) =>
            this.request(peerId, "key_share", {
                action: "key_share_request",
                deckId: this.engine.deckId,
                dealPosition,
                peerId: departedId,
            })
        ));
        const shares = [];
        const mine = this.keyShares.get(departedId)?.[dealPosition];
        if (mine !== undefined) shares.push(share(this.me, mine));
        responses.forEach((response, index) => {
            const value = response.status === "fulfilled" ? response.value.share : undefined;
            if (Number.isInteger(value) && value >= 0 && BigInt(value) < P2PEngine.keySharing.PRIME) {
                shares.push(share(holders[index], value));
            }
        });
        try {
            const key = P2PEngine.keySharing.combine(shares, this.threshold);
            this.logCardMessage("KEY REBUILT", { dealPosition, departedId, shares: shares.length });
            return key;
        } catch (error) {
            this.cancelHand("Not enough players are left to open the remaining cards.");
            throw error;
        }
    }

    /** Hand out my key shares for the community cards to every other player. */
    distributeKeyShares() {
        // Two players cannot back each other up: the survivor would hold every share.
        // Spectators hold no keys.
        if (!this.order || this.order.length < 3 || this.isSpectator) return;
        const shares = this.engine.createKeyShares(this.boardPositions(), this.threshold);
        for (const [peerId, values] of Object.entries(shares)) {
            this.sendTo(peerId, { action: "key_shares", deckId: this.engine.deckId, shares: values });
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
        this.rejectPending(() => true, "You have left the game.");
        this.connectionManager.leaveGame(reason);
    }

    // ---------------------------------------------------------- departures

    /**
     * This peer lost its connection to a player: vote that they have left.
     * @param {string} peerId
     * @returns {void}
     */
    reportDisconnect(peerId) {
        // Spectators do not vote: only players decide who has left the hand.
        if (this.hasLeftGame || this.isSpectator || !this.order?.includes(peerId) || peerId === this.me ||
            this.departed.has(peerId)) return;
        this.broadcast({ action: "leave_vote", peerId });
        this.addLeaveVote(peerId, this.me);
    }

    /**
     * A player is agreed to have left once a majority of the seats (n // 2 + 1),
     * or every other remaining player if fewer are left, has lost them.
     * One peer's lost connection is not enough to drop a player.
     * @param {string} peerId
     * @param {string} voter
     */
    addLeaveVote(peerId, voter) {
        if (this.departed.has(peerId)) return;
        const votes = this.leaveVotes.get(peerId) || new Set();
        votes.add(voter);
        this.leaveVotes.set(peerId, votes);
        this.countLeaveVotes(peerId);
    }

    /** Confirm a departure once enough players still at the table voted for it. @param {string} peerId */
    countLeaveVotes(peerId) {
        const votes = this.leaveVotes.get(peerId);
        if (!votes || this.departed.has(peerId)) return;
        const voters = this.liveOrder.filter((id) => id !== peerId);
        const needed = Math.min(this.threshold, voters.length);
        const counted = [...votes].filter((id) => voters.includes(id)).length;
        if (counted >= needed) this.confirmDeparture(peerId);
    }

    /**
     * Record that a player has left this deck, hand the leader role on if
     * needed, and cancel the hand if it can no longer be finished.
     * @param {string} peerId
     */
    confirmDeparture(peerId) {
        const wasLeader = this.leaderId === peerId;
        this.departed.add(peerId);
        this.leaveVotes.delete(peerId);
        this.nextHandReady.delete(peerId);
        this.rejectPending((pending) => pending.peerId === peerId, `${peerId} has left the table.`);
        this.notifyWaiters();
        this.logCardMessage("PLAYER LEFT", { departedId: peerId });
        this.onPlayerDeparted?.(peerId);
        if (wasLeader) {
            this.nextHandReadySentTo = null;
            this.onLeaderChanged?.(this.leaderId);
        }
        // Re-count the others: fewer voters are left, so fewer votes may be needed.
        for (const suspect of [...this.leaveVotes.keys()]) this.countLeaveVotes(suspect);

        // A deck that is not finished cannot be finished without the player
        // who left. Once it is dealt, the hand goes on: a card that can no
        // longer be opened (too few shares) cancels it when it is needed.
        if (this.gameState?.phase !== "finished" && (this.awaitingDeck || !this.engine.deckReady)) {
            this.cancelHand("A player left while the deck was being shuffled.");
        }
    }

    /**
     * Stop the current hand. Bets are void; the leader can deal the next hand
     * to the players who are left.
     * @param {string} reason
     * @param {{broadcast?: boolean}} [options]
     */
    cancelHand(reason, { broadcast = true } = {}) {
        const deckId = this.engine.deckId;
        if (this.cancelledDeckId === deckId || this.gameState?.phase === "finished") return;
        this.cancelledDeckId = deckId;
        this.rejectPending(() => true, "The hand was cancelled.");
        if (broadcast) this.broadcast({ action: "cancel_hand", deckId, reason });
        this.onHandCancelled?.(reason);
    }

    /**
     * Resolve to true as soon as `check()` holds, or false after `ms`.
     * Re-checked whenever a departure is confirmed or the showdown opens.
     * @param {() => boolean} check
     * @param {number} ms
     * @returns {Promise<boolean>}
     */
    waitFor(check, ms) {
        if (check()) return Promise.resolve(true);
        return new Promise((resolve) => {
            const waiter = () => {
                if (!check()) return;
                clearTimeout(timer);
                this.waiters.delete(waiter);
                resolve(true);
            };
            const timer = setTimeout(() => {
                this.waiters.delete(waiter);
                resolve(false);
            }, ms);
            this.waiters.add(waiter);
        });
    }

    /** Re-check every pending `waitFor` condition. */
    notifyWaiters() {
        for (const check of [...this.waiters]) check();
    }

    // -------------------------------------------------------------- requests

    /**
     * Send a request and resolve with the matching response message.
     * @param {string} peerId
     * @param {string} expects Action of the response.
     * @param {PokerMessage} message
     * @returns {Promise<PokerMessage>}
     */
    request(peerId, expects, message) {
        const requestId = `${this.me}-${Date.now()}-${++this.requestCounter}`;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingRequests.delete(requestId);
                reject(new Error(`Timed out waiting for ${peerId}.`));
            }, Poker.REQUEST_TIMEOUT_MS);
            this.pendingRequests.set(requestId, {
                peerId, deckId: message.deckId, dealPosition: message.dealPosition, expects, resolve, reject, timer,
            });
            try {
                this.logCardMessage(`SEND ${message.action.toUpperCase()}`, {
                    to: peerId, requestId, dealPosition: message.dealPosition,
                });
                this.connectionManager.sendGameMessage(peerId, "Poker", { ...message, requestId });
            } catch (error) {
                clearTimeout(timer);
                this.pendingRequests.delete(requestId);
                reject(error);
            }
        });
    }

    /**
     * Ask one peer for a card key: by default its own, or with `keyOf` a
     * departed player's key that the peer holds for its own hole card.
     * @param {string} peerId
     * @param {CardRequest & {keyOf?: string}} request
     * @returns {Promise<number>}
     */
    async requestKeyFromPeer(peerId, request) {
        const response = await this.request(peerId, "card_key", { action: "card_key_request", ...request });
        if (!P2PEngine.cipher.isKey(response.key)) {
            throw new Error(`${peerId} sent an invalid card key.`);
        }
        return response.key;
    }

    /** @param {(pending: PendingRequest) => boolean} match @param {string} reason */
    rejectPending(match, reason) {
        for (const [requestId, pending] of this.pendingRequests) {
            if (!match(pending)) continue;
            clearTimeout(pending.timer);
            this.pendingRequests.delete(requestId);
            pending.reject(new Error(reason));
        }
    }

    // -------------------------------------------------------------- messages

    /**
     * Route an incoming Poker protocol message to its handler.
     * @param {PokerMessage} message
     * @param {string} from
     * @returns {Promise<void>}
     */
    async receiveGameMessage(message, from) {
        if (!message || typeof message.action !== "string") {
            throw new TypeError("Poker message must include an action.");
        }
        switch (message.action) {
            case "card_key_request": return this.handleKeyRequest(message, from);
            case "key_share_request": return this.handleShareRequest(message, from);
            case "card_key":
            case "key_share": return this.handleResponse(message, from);
            case "key_shares": return this.handleKeyShares(message, from);
            case "leave_vote": return this.handleLeaveVote(message, from);
            case "cancel_hand": return this.handleCancelHand(message, from);
            case "player_action": {
                if (!this.order || !this.order.includes(from) || this.departed.has(from) ||
                    typeof message.move !== "string" || !Number.isInteger(message.revision)) {
                    throw new Error("Invalid player action.");
                }
                this.onPlayerAction?.({ playerId: from, move: message.move,
                    amount: message.amount, revision: message.revision });
                return;
            }
            case "chat_message": {
                if (!this.connectionManager.peer_ids.includes(from) ||
                    typeof message.chatId !== "string" ||
                    typeof message.text !== "string" || message.text.length < 1 || message.text.length > 500) {
                    throw new Error("Invalid chat message.");
                }
                if (this.receivedChatMessages.has(message.chatId)) return;
                this.rememberChat(message.chatId);
                this.onChatMessage?.({ peerId: from, text: message.text });
                return;
            }
            case "next_hand_ready": {
                // Not tied to a betting revision, so it also works for cancelled
                // hands and for a leader who took over. Cleared at each new hand.
                if (this.leaderId !== this.me || !this.liveOrder.includes(from)) {
                    throw new Error("Invalid next-hand readiness message.");
                }
                this.nextHandReady.add(from);
                this.onNextHandReady?.(from);
                return;
            }
            case "new_hand": {
                if (from !== this.leaderId || (this.gameState && this.gameState.phase !== "finished")) {
                    throw new Error("A new hand can only be started by the leader after a hand ends.");
                }
                this.resetForNextHand();
                return;
            }
            default:
                throw new Error(`Unknown Poker message action: ${message.action}`);
        }
    }

    /**
     * Send a card key, but only to a player allowed to see that card. The
     * request names a position, not a value, so there is nothing to forge.
     * With `keyOf`, the card's owner hands over a departed player's key it
     * received for its own hole card, and only at showdown.
     * @param {PokerMessage} message
     * @param {string} from
     */
    async handleKeyRequest(message, from) {
        if (!this.engine.deckReady || !this.order) {
            throw new Error("Cannot hand out card keys before the final deck is ready.");
        }
        this.logCardMessage("RECEIVE KEY REQUEST", {
            from, requestId: message.requestId, dealPosition: message.dealPosition, visibility: message.visibility,
        });

        const ownerId = this.getCardOwner(message.dealPosition);
        if (ownerId !== null && message.visibility === "public") {
            // A showdown request can arrive before this peer has replayed the
            // last move (it may still be animating the previous street). Wait
            // until this peer reaches the showdown itself, and has agreed that
            // the player whose key is asked for has left, instead of refusing.
            const deckId = this.engine.deckId;
            await this.waitFor(() => this.engine.deckId !== deckId ||
                (this.canRevealAtShowdown(ownerId) &&
                    (message.keyOf === undefined || message.keyOf === this.me ||
                        this.departed.has(message.keyOf))),
            Poker.REQUEST_TIMEOUT_MS);
        }
        const showdownReveal = ownerId !== null && message.visibility === "public" &&
            this.canRevealAtShowdown(ownerId);
        const expectedVisibility = ownerId === null || showdownReveal ? "public" : "private";
        if (typeof message.requestId !== "string" ||
            message.deckId !== this.engine.deckId || this.cancelledDeckId === message.deckId ||
            from === this.me ||
            // Spectators may receive keys for public cards only.
            !(this.liveOrder.includes(from) ||
                (this.spectators.includes(from) && expectedVisibility === "public")) ||
            message.ownerId !== ownerId || message.visibility !== expectedVisibility ||
            (expectedVisibility === "private" && from !== ownerId)) {
            throw new Error("Poker card-key request is not authorized.");
        }

        let key;
        if (message.keyOf === undefined || message.keyOf === this.me) {
            key = this.engine.getCardKey(message.dealPosition);
        } else {
            const held = this.heldKeys.get(message.dealPosition);
            if (!this.departed.has(message.keyOf) || ownerId !== this.me || !showdownReveal || !held) {
                throw new Error("Only a card's owner can hand over a departed player's key, at showdown.");
            }
            key = held[this.order.indexOf(message.keyOf)];
        }
        this.sendTo(from, {
            action: "card_key",
            requestId: message.requestId,
            deckId: message.deckId,
            dealPosition: message.dealPosition,
            key,
        });
    }

    /**
     * Send my share of a departed player's key for a community card. Shares
     * are only released once the table agrees the player has left: otherwise
     * a majority could rebuild a present player's key at will.
     * @param {PokerMessage} message
     * @param {string} from
     * @returns {Promise<void>}
     */
    async handleShareRequest(message, from) {
        if (typeof message.requestId !== "string" || !this.order ||
            message.deckId !== this.engine.deckId || from === this.me ||
            !(this.liveOrder.includes(from) || this.spectators.includes(from)) ||
            !this.order.includes(message.peerId) ||
            this.getCardOwner(message.dealPosition) !== null) {
            throw new Error("Key-share request is not authorized.");
        }
        if (!(await this.waitFor(() => this.departed.has(message.peerId), Poker.DEPARTURE_WAIT_MS))) {
            throw new Error("Refusing to share the key of a player who has not left.");
        }
        const share = this.keyShares.get(message.peerId)?.[message.dealPosition];
        if (share === undefined) {
            throw new Error("This peer holds no share for that key.");
        }
        this.sendTo(from, {
            action: "key_share",
            requestId: message.requestId,
            deckId: message.deckId,
            dealPosition: message.dealPosition,
            share,
        });
    }

    /**
     * Store the shares another player handed out for their community-card keys.
     * @param {PokerMessage & {shares: Record<string, number>}} message
     * @param {string} from
     */
    handleKeyShares(message, from) {
        const positions = this.order ? this.boardPositions().map(String) : [];
        const entries = Object.entries(message.shares || {});
        if (!this.order || message.deckId !== this.engine.deckId || from === this.me ||
            !this.order.includes(from) || this.keyShares.has(from) ||
            entries.length !== positions.length ||
            entries.some(([position, y]) => !positions.includes(position) ||
                !Number.isInteger(y) || y < 0 || BigInt(y) >= P2PEngine.keySharing.PRIME)) {
            throw new Error("Invalid key shares.");
        }
        this.keyShares.set(from, Object.fromEntries(entries.map(([position, y]) => [Number(position), y])));
    }

    /** @param {PokerMessage} message @param {string} from */
    handleLeaveVote(message, from) {
        if (!this.order || !this.liveOrder.includes(from) || !this.order.includes(message.peerId) ||
            from === message.peerId) {
            throw new Error("Invalid leave vote.");
        }
        this.addLeaveVote(message.peerId, from);
    }

    /**
     * Another player cannot continue the hand. Accepted only from a player at
     * the table, for this deck, and once someone has actually left, so a
     * cancel cannot be used to void a hand that is going badly.
     * @param {PokerMessage & {reason?: string}} message
     * @param {string} from
     * @returns {Promise<void>}
     */
    async handleCancelHand(message, from) {
        if (!this.order || message.deckId !== this.engine.deckId || !this.liveOrder.includes(from)) {
            throw new Error("Invalid cancel request.");
        }
        // Only accept it if a player really is gone: agreed by the table, or at
        // least unreachable from here too.
        const someoneGone = () => this.departed.size > 0 ||
            this.order.some((peerId) => peerId !== this.me && !this.isConnected(peerId));
        if (!(await this.waitFor(someoneGone, Poker.DEPARTURE_WAIT_MS))) {
            throw new Error("Refusing to cancel a hand nobody has left.");
        }
        const reason = typeof message.reason === "string" ? message.reason.slice(0, 200) : "The hand was cancelled.";
        this.cancelHand(reason, { broadcast: false });
    }

    /**
     * Match a response to its outstanding request and resolve it.
     * @param {PokerMessage} message
     * @param {string} from
     */
    handleResponse(message, from) {
        this.logCardMessage(`RECEIVE ${message.action.toUpperCase()}`, {
            from, requestId: message.requestId, dealPosition: message.dealPosition,
        });
        const pending = this.pendingRequests.get(message.requestId);
        if (!pending || pending.peerId !== from || pending.expects !== message.action ||
            message.deckId !== pending.deckId || message.dealPosition !== pending.dealPosition) {
            throw new Error("Unexpected Poker response.");
        }
        clearTimeout(pending.timer);
        this.pendingRequests.delete(message.requestId);
        pending.resolve(message);
    }

    /**
     * Emit a card-protocol event to the optional UI/test logger.
     * @param {string} action
     * @param {Object} details
     */
    logCardMessage(action, details) {
        if (typeof this.onCardLog === "function") {
            this.onCardLog({ action, peerId: this.me, ...details });
        }
    }
}
