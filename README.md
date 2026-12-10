# UltraPoker Architecture

UltraPoker is a browser-based, peer-to-peer card-game prototype. The browser pages
compose three layers: `PeerConnectionManager` transports messages, `P2PEngine`
coordinates the generic encrypted deck, and `Poker` applies poker-specific card
ownership, reveal, action, and chat rules. The current demo UI lives in
`poker_final_demo.html`.

## Components

### PeerConnectionManager (`connectionManager.js`)

- Creates a PeerJS identity and maintains direct peer connections.
- Sends ordinary game messages and routes named game messages to registered
  handlers.
- Provides acknowledged, retried delivery for the deck-ceremony messages.
- Tracks connected peers and relays discovered peer IDs.

It does not own card rules or decrypt cards. Deck protocol messages are routed
to the engine; `"Poker"` game messages are routed to the poker handler.

### P2PEngine (`Engine.js`)

- Holds the card definitions and a deck represented by numeric card IDs.
- Accepts a shared participant order with one leader at index `0`.
- Runs the two-phase deck ceremony (shuffle, then lock) described below.
- Keeps each participant's keys locally: one shuffle key and one card key per
  deal position.
- Stores the final encrypted deck, hands out this peer's key for a position,
  and reveals a card once it has every participant's key for that position.

The engine is game-agnostic. It does not decide who receives a private card or
when community cards are revealed. All layers go through `P2PEngine.cipher`,
which must be commutative. It is currently XOR, a proof-of-concept placeholder:
XOR is linear, so one known card reveals a whole-deck shuffle layer. Replacing
it with a non-linear commutative cipher (for example SRA, `m^e mod P`) does not
change the protocol.

### Poker (`Poker.js`)

- Associates the encrypted deck order with poker players.
- Assigns the first two cards per player in round-robin order; later positions
  are public cards.
- Allows a player to request only their own private cards. Public card requests
  can be made by any player.
- Asks every other participant for its card key at a deal position. A peer
  sends its key only if the requester owns that hole card, the card is public,
  or the hole card belongs to an active player at showdown.
- Removes all keys locally, so no peer ever decrypts a value chosen by another.
- Broadcasts turn actions and room chat directly to connected peers.
- Allows hole cards to be requested by all players only after each peer reaches
  showdown in the shared action sequence; folded players' cards remain hidden.
- Leaves the peer network if a card cannot be decrypted, since this may
  indicate a dishonest participant.

Poker does not reveal an entire encrypted deck. Reveal proceeds one card at a
time, removing the relevant participant layers while leaving the shared final
deck unchanged.

### Final P2P demo (`poker_final_demo.html`)

- A room host shares their PeerJS ID; guests connect to that ID.
- The host starts the deck ceremony after at least two players are connected.
- Each player reveals their own two private cards locally.
- The players replay the same sequenced fold/check/call/raise actions and each
  peer independently validates turns and computes blinds, stacks, and the pot.
- Each peer independently reveals the board as the hand advances through flop,
  turn, and river, then reveals active players' hole cards at showdown, ranks
  the hands, and calculates the pot award (including ties).
- Once every peer marks the hand resolved, the room owner can deal another
  freshly encrypted hand; the button rotates and the action history remains.
- Shows whose turn it is, keeps a synchronized action history, and includes
  room chat sent directly across the peer mesh.

`poker_deal_demo.html` remains available as the earlier table demo.

Gameplay has no authoritative host, but the room owner still starts the deck
ceremony and chooses the participant order. This prototype has no consensus or
recovery if peers disagree or disconnect; chips also reset for each hand.

## Deck ceremony

The host creates the participant order and a random deck ID and sends both to
every participant. The deck then passes through every participant twice, in
order. Each participant accepts it only from the one before it.

1. **Shuffle phase.** Each participant shuffles the whole deck and encrypts
   every card with one shuffle key.
2. **Lock phase.** The order is now final, so a position in the deck is a deal
   position. Each participant removes its shuffle key and encrypts each
   position `p` with its own card key `k[p]`.
3. The participant who performs the last lock step sends the final deck to
   everyone.

Each participant ends with N+1 secret keys: one shuffle key, no longer needed,
and one card key per deal position. During the shuffle phase every card
carries the same keys, so a repeated value means a duplicated card and the deck
is rejected.

Reliable deck messages carry a transfer ID. Receivers acknowledge a transfer
and avoid applying a retried transfer more than once. The acknowledgement
confirms receipt, not successful completion of game-level work.

## Card reveal

To reveal the card at deal position `p`, a player asks every other participant
for its card key `k[p]`, adds its own, and removes them all from the final
deck's value at `p`. The cipher is commutative, so keys can arrive in any
order. Requests name a position and a deck ID, never a value, so a requester
cannot make a peer decrypt something else.

- **Hole card:** peers send `k[p]` only to the card's owner.
- **Community card:** peers send `k[p]` to any player.
- **Showdown:** peers send keys for the hole cards of players who have not
  folded.

## Current limitations

- The XOR cipher is not secure encryption: a player who saw the deck right
  after the shuffle phase can read every card once they know one.
- A peer can send a wrong card key. The requester notices that the card does
  not decrypt, but not which peer cheated. Publishing all keys after the hand
  for an audit would catch it.
- Public card keys are given out on request at any time. Nothing yet stops a
  player from asking for the turn or river early.
- The host is a single point of coordination; leader election and recovery after
  host disconnection are not implemented.
- Peer discovery and room membership are prototype-level and do not provide
  authenticated membership or consensus.
- Poker betting, blinds, turn enforcement, hand evaluation, and winner
  determination are future work.
