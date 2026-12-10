/**
 * @typedef {Object} DeckProtocolMessage
 * @property {string[]} [order] Participant order announced by the leader.
 * @property {string} [deckId] Identifies one hand's deck so stale messages are rejected.
 * @property {number[]} [deck] Encrypted card values being passed through the ceremony.
 * @property {number} [step] Index of the ceremony step the receiver must perform.
 */

/**
 * Minimum connection-manager API used by the generic deck engine.
 * @typedef {Object} EngineConnectionManager
 * @property {string} id This peer's network ID.
 * @property {(type: "deck_order"|"deck_forward"|"deck_ready", handler: (message: DeckProtocolMessage, from: string) => void|Promise<void>) => void} registerReliableMessageHandler
 * @property {(peerId: string, type: "deck_order"|"deck_forward"|"deck_ready", payload: Object) => Promise<void>} sendReliableMessage
 */

/**
 * The cipher used for every deck layer. The protocol only needs it to be
 * commutative: layers may be added and removed in any order.
 *
 * XOR is a proof-of-concept placeholder. It is linear, so one known
 * plaintext/ciphertext pair reveals the key of a whole-deck layer. Replace it
 * with a non-linear commutative cipher (for example SRA: m^e mod P) without
 * changing the protocol.
 */
const XorDeckCipher = {
  /** @returns {number} A non-zero random 32-bit key. */
  randomKey() {
    if (!globalThis.crypto || !globalThis.crypto.getRandomValues) {
      throw new Error("Secure random number generation is unavailable.");
    }
    const key = new Uint32Array(1);
    do {
      globalThis.crypto.getRandomValues(key);
    } while (key[0] === 0);
    return key[0];
  },
  /** @param {number} value @param {number} key @returns {number} */
  encrypt(value, key) {
    return (value ^ key) >>> 0;
  },
  /** @param {number} value @param {number} key @returns {number} */
  decrypt(value, key) {
    return (value ^ key) >>> 0;
  },
  /** @param {unknown} value @returns {boolean} */
  isValue(value) {
    return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
  },
  /** @param {unknown} key @returns {boolean} */
  isKey(key) {
    return Number.isInteger(key) && key > 0 && key <= 0xffffffff;
  },
};

/**
 * Generic two-phase mental-poker deck.
 *
 * Phase 1 (shuffle): each peer in order shuffles the whole deck and encrypts
 * every card with one shuffle key.
 * Phase 2 (lock): the order is now final. Each peer in order removes its
 * shuffle key and encrypts each position p with its own card key.
 *
 * Every peer ends up holding one shuffle key plus one key per card. To reveal
 * the card at position p, a player collects every peer's key for p and
 * removes them locally; no peer ever decrypts a value chosen by someone else.
 */
class P2PEngine {
  /** The cipher used for shuffle and card keys. */
  static cipher = XorDeckCipher;

  /**
   * @param {{deck?: string[], random?: () => number}} [options]
   */
  constructor({ deck = P2PEngine.createStandardDeck(), random = P2PEngine.secureRandom } = {}) {
    /** @type {string[]} Card labels; ceremony values are indexes into this list. */
    this.cardDefinitions = [...deck];
    /** @type {() => number} Random source in [0, 1) used for shuffling. */
    this.random = random;
    /** @type {number[]} The final deck, locked by every peer's card keys. */
    this.EncryptedDeck = [];
    /** @type {string[]|null} Participant order; the leader is at index zero. */
    this.order = null;
    /** @type {string|null} Identifies the current hand's deck. */
    this.deckId = null;
    /** @type {boolean} Whether the final encrypted deck is ready for dealing. */
    this.deckReady = false;
    /** @type {number|null} This peer's phase-1 key for the current deck. */
    this.shuffleKey = null;
    /** @type {number[]} This peer's phase-2 keys, indexed by deal position. */
    this.cardKeys = [];
    /** @type {Set<number>} Ceremony steps this peer has already performed. */
    this.processedSteps = new Set();
    /** @type {((event: {stage: string, deck: number[]}) => void)|null} */
    this.onDeckStage = null;
    /** @type {EngineConnectionManager|null} */
    this.connectionManager = null;
  }

  /**
   * Create the engine's default card-definition list.
   * @returns {string[]}
   */
  static createStandardDeck() {
    const suits = ["♣", "♦", "♥", "♠",
                   "☪", "𖤓", "☘", "✝",
                   "☠", "᪥"];
    const ranks = [
      "A", "2", "3", "4", "5", "6", "7",
      "8", "9", "10", "J", "Q", "K",
    ];
    return suits.flatMap((suit) => ranks.map((rank) => `${rank}${suit}`));
  }

  /** @returns {number} A cryptographically random number in [0, 1). */
  static secureRandom() {
    const words = new Uint32Array(2);
    globalThis.crypto.getRandomValues(words);
    return (words[0] * 2 ** 21 + (words[1] >>> 11)) / 2 ** 53;
  }

  /** @returns {string} A random identifier for one hand's deck. */
  static createDeckId() {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  /**
   * Fisher–Yates shuffle of a copy of the deck.
   * @template T
   * @param {T[]} deck
   * @returns {T[]}
   */
  shuffleDeck(deck) {
    const shuffled = [...deck];
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const value = this.random();
      if (!Number.isFinite(value) || value < 0 || value >= 1) {
        throw new RangeError("Random source must return a number in [0, 1).");
      }
      const j = Math.floor(value * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled;
  }

  /**
   * Register this engine as the handler for reliable deck-ceremony messages.
   * @param {EngineConnectionManager} connectionManager
   * @returns {void}
   */
  attachConnectionManager(connectionManager) {
    this.connectionManager = connectionManager;
    connectionManager.registerReliableMessageHandler("deck_order", (message, from) =>
      this.receiveDeckOrder(message, from)
    );
    connectionManager.registerReliableMessageHandler("deck_forward", (message, from) =>
      this.receiveDeck(message, from)
    );
    connectionManager.registerReliableMessageHandler("deck_ready", (message, from) =>
      this.receiveFinalDeck(message, from)
    );
  }

  /**
   * Start a new hand's deck ceremony. Only the first peer in the order may start it.
   * @param {string[]} order Unique participant IDs, with the leader first.
   * @param {EngineConnectionManager} [connectionManager]
   * @returns {Promise<void>}
   */
  async startDeckCeremony(order, connectionManager = this.connectionManager) {
    if (!connectionManager) {
      throw new Error("A connection manager is required to start the deck ceremony.");
    }
    this.attachConnectionManager(connectionManager);
    this.validateOrder(order);
    if (order[0] !== connectionManager.id) {
      throw new Error("Only the first peer in the order can start the deck ceremony.");
    }

    this.resetDeck(order, P2PEngine.createDeckId());
    const deck = this.cardDefinitions.map((_, index) => index);
    this.reportDeckStage("before-encryption", deck);

    // Every participant learns the order and deck ID before any deck arrives.
    await Promise.all(order.slice(1).map((peerId) =>
      connectionManager.sendReliableMessage(peerId, "deck_order", {
        order: this.order,
        deckId: this.deckId,
      })
    ));
    await this.processDeckStep(deck, 0);
  }

  /**
   * Reject an empty order, non-string IDs, or duplicate participants.
   * @param {unknown} order
   * @returns {asserts order is string[]}
   */
  validateOrder(order) {
    if (!Array.isArray(order) || order.length === 0 ||
        order.some((peerId) => typeof peerId !== "string" || peerId.length === 0) ||
        new Set(order).size !== order.length) {
      throw new TypeError("Deck order must contain unique, non-empty peer IDs.");
    }
  }

  /**
   * Forget the previous hand's deck and keys.
   * @param {string[]} order
   * @param {string} deckId
   * @returns {void}
   */
  resetDeck(order, deckId) {
    this.order = [...order];
    this.deckId = deckId;
    this.deckReady = false;
    this.EncryptedDeck = [];
    this.shuffleKey = null;
    this.cardKeys = [];
    this.processedSteps.clear();
  }

  /**
   * Accept the participant order only from its announced leader.
   * @param {DeckProtocolMessage} message
   * @param {string} from
   * @returns {void}
   */
  receiveDeckOrder(message, from) {
    this.validateOrder(message.order);
    if (typeof message.deckId !== "string" || !/^[0-9a-f]{32}$/.test(message.deckId)) {
      throw new TypeError("Deck order must include a valid deck ID.");
    }
    if (from !== message.order[0] || !message.order.includes(this.connectionManager.id)) {
      throw new Error("Deck order must come from its leader and include this peer.");
    }
    this.resetDeck(message.order, message.deckId);
  }

  /**
   * The peer that performs a ceremony step. Steps 0..n-1 are the shuffle
   * phase and steps n..2n-1 are the lock phase, both in player order.
   * @param {number} step
   * @returns {string}
   */
  stepOwner(step) {
    return this.order[step % this.order.length];
  }

  /**
   * Check that a received deck has the right size and only valid values.
   * @param {unknown} deck
   * @param {boolean} requireDistinct Shuffle-phase decks must not repeat values.
   * @returns {asserts deck is number[]}
   */
  validateDeck(deck, requireDistinct) {
    if (!Array.isArray(deck) || deck.length !== this.cardDefinitions.length ||
        deck.some((value) => !P2PEngine.cipher.isValue(value))) {
      throw new TypeError("Received an invalid encrypted deck.");
    }
    // Every card carries the same shuffle keys, so a duplicate value means a
    // duplicated card. Lock-phase values use per-card keys and may collide.
    if (requireDistinct && new Set(deck).size !== deck.length) {
      throw new Error("Encrypted deck contains duplicate cards.");
    }
  }

  /**
   * Accept a deck from the peer that performed the previous step, then perform ours.
   * @param {DeckProtocolMessage} message
   * @param {string} from
   * @returns {Promise<void>}
   */
  async receiveDeck(message, from) {
    if (!this.order) {
      throw new Error("Received a deck before the leader's order.");
    }
    if (message.deckId !== this.deckId) {
      throw new Error("Received a deck for a different hand.");
    }
    const step = message.step;
    const stepCount = this.order.length * 2;
    if (!Number.isInteger(step) || step < 1 || step >= stepCount ||
        this.stepOwner(step) !== this.connectionManager.id ||
        this.stepOwner(step - 1) !== from ||
        this.processedSteps.has(step)) {
      throw new Error("Encrypted deck was forwarded out of order.");
    }
    this.validateDeck(message.deck, step <= this.order.length);
    await this.processDeckStep(message.deck, step);
  }

  /**
   * Apply this peer's layer for one step and pass the deck on. After the last
   * lock step the deck is complete and is sent to every other participant.
   * @param {number[]} deck
   * @param {number} step
   * @returns {Promise<void>}
   */
  async processDeckStep(deck, step) {
    this.processedSteps.add(step);
    const playerCount = this.order.length;
    const isShufflePhase = step < playerCount;
    const result = isShufflePhase ? this.applyShuffleLayer(deck) : this.applyLockLayer(deck);
    this.reportDeckStage(isShufflePhase ? "after-shuffle" : "after-lock", result);

    const nextStep = step + 1;
    if (nextStep === playerCount * 2) {
      this.completeDeck(result);
      this.reportDeckStage("fully-encrypted", result);
      await Promise.all(this.order
        .filter((peerId) => peerId !== this.connectionManager.id)
        .map((peerId) => this.connectionManager.sendReliableMessage(peerId, "deck_ready", {
          deck: result,
          order: this.order,
          deckId: this.deckId,
        })));
      return;
    }

    const nextPeer = this.stepOwner(nextStep);
    if (nextPeer === this.connectionManager.id) {
      // Only possible with a single participant.
      await this.processDeckStep(result, nextStep);
      return;
    }
    await this.connectionManager.sendReliableMessage(nextPeer, "deck_forward", {
      deck: result,
      step: nextStep,
      deckId: this.deckId,
    });
  }

  /**
   * Phase 1: shuffle the whole deck and encrypt every card with one shuffle key.
   * @param {number[]} deck
   * @returns {number[]}
   */
  applyShuffleLayer(deck) {
    const { cipher } = P2PEngine;
    this.shuffleKey = cipher.randomKey();
    return this.shuffleDeck(deck).map((value) => cipher.encrypt(value, this.shuffleKey));
  }

  /**
   * Phase 2: positions are final. Remove this peer's shuffle key and lock each
   * position with its own card key, remembered by deal position.
   * @param {number[]} deck
   * @returns {number[]}
   */
  applyLockLayer(deck) {
    const { cipher } = P2PEngine;
    if (this.shuffleKey === null) {
      throw new Error("Cannot lock a deck this peer has not shuffled.");
    }
    this.cardKeys = deck.map(() => cipher.randomKey());
    return deck.map((value, position) =>
      cipher.encrypt(cipher.decrypt(value, this.shuffleKey), this.cardKeys[position])
    );
  }

  /**
   * Notify an optional UI/test observer of a copy of a deck-stage snapshot.
   * @param {string} stage
   * @param {number[]} deck
   * @returns {void}
   */
  reportDeckStage(stage, deck) {
    if (typeof this.onDeckStage === "function") {
      this.onDeckStage({ stage, deck: [...deck] });
    }
  }

  /**
   * Save the completed shared deck.
   * @param {number[]} deck
   * @returns {void}
   */
  completeDeck(deck) {
    this.EncryptedDeck = [...deck];
    this.deckReady = true;
  }

  /**
   * Accept the final deck from the peer that performed the last lock step.
   * @param {DeckProtocolMessage} message
   * @param {string} from
   * @returns {void}
   */
  receiveFinalDeck(message, from) {
    if (!this.order || message.deckId !== this.deckId ||
        from !== this.stepOwner(this.order.length * 2 - 1) ||
        JSON.stringify(message.order) !== JSON.stringify(this.order) ||
        !this.processedSteps.has(this.order.length + this.order.indexOf(this.connectionManager.id))) {
      throw new Error("Received an invalid final encrypted deck.");
    }
    this.validateDeck(message.deck, false);
    this.completeDeck(message.deck);
    this.reportDeckStage("fully-encrypted", message.deck);
  }

  /**
   * This peer's card key for one deal position. The caller decides who may receive it.
   * @param {number} dealPosition
   * @returns {number}
   */
  getCardKey(dealPosition) {
    if (!this.deckReady || !Number.isInteger(dealPosition) ||
        dealPosition < 0 || dealPosition >= this.cardKeys.length) {
      throw new Error("This peer has no key for the requested card.");
    }
    return this.cardKeys[dealPosition];
  }

  /**
   * Remove every peer's card key from one position of the final deck.
   * @param {number} dealPosition
   * @param {number[]} keys One card key from each participant, in any order.
   * @returns {number} The card's index into `cardDefinitions`.
   */
  revealCard(dealPosition, keys) {
    const { cipher } = P2PEngine;
    if (!this.deckReady || !Number.isInteger(dealPosition) ||
        dealPosition < 0 || dealPosition >= this.EncryptedDeck.length) {
      throw new RangeError("Card position is outside the encrypted deck.");
    }
    if (!Array.isArray(keys) || keys.length !== this.order.length ||
        keys.some((key) => !cipher.isKey(key))) {
      throw new TypeError("A valid card key is required from every participant.");
    }
    const cardId = keys.reduce(
      (value, key) => cipher.decrypt(value, key),
      this.EncryptedDeck[dealPosition]
    );
    if (typeof this.cardDefinitions[cardId] !== "string") {
      throw new Error("Card keys did not decrypt to a card in this deck.");
    }
    return cardId;
  }
}
