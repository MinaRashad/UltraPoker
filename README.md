# UltraPoker

UltraPoker is a browser-based, peer-to-peer Texas Hold'em prototype. There is no
game server: players connect directly to each other, shuffle and encrypt the
deck together (mental poker), and each browser replays the same sequence of
moves to keep its own copy of the game state. A player who leaves mid-hand does
not stop the game: the players who remain can rebuild the keys they need.

This is a proof of concept. Simplicity is preferred over production-grade
cryptography where the protocol does not depend on it (see [The cipher](#the-cipher)).

## Running it

Serve the folder over HTTP (or open it from any static host) and open
`poker_table.html` in two or more browsers or phones. One player creates a
table and shares the invite link or QR code; the others join with it. The host
deals once everyone is connected.

| File | Purpose |
| --- | --- |
| `poker_table.html` | The main demo: a phone-first table UI. |
| `connectionManager.js` | Peer-to-peer transport (PeerJS). |
| `Engine.js` | Game-agnostic encrypted deck and key sharing. |
| `Poker.js` | Poker card ownership, reveal rules, moves, departures. |
| `assets/` | Sound effects used by `poker_table.html`. |
| `lib/qrcode.js` | QR codes for invite links. |
| `poker_final_demo.html`, `poker_deal_demo.html` | Earlier demos. |
| `test_deck_shuffle.html` | Visual check of the shuffle phase. |

## Architecture

The code is split into three layers so that the deck protocol can be reused by
other card games:

- **`PeerConnectionManager`** owns the network. It creates a PeerJS identity,
  keeps one connection per peer in a full mesh, relays newly discovered peers,
  sends heartbeats, and reports peers it loses. Deck-ceremony messages get
  acknowledged, retried delivery; game messages are routed by game name.
- **`P2PEngine`** owns the deck. It runs the shuffle ceremony, holds this peer's
  keys, reveals a card once it has every key for it, and splits keys into
  shares. It knows nothing about poker: it never decides who may see a card.
- **`Poker`** owns the rules on top: which positions are whose hole cards, who
  may receive which key, the move sequence, players leaving, and who leads.

The deck is 130 cards: 13 ranks in 10 suits. With 10 suits, five of a kind is
possible, and it ranks above a straight flush.

## Deck ceremony

The leader picks the seat order and a random 32-hex-character deck ID and sends
both to every player. The deck then passes around the table **twice**, in seat
order. Each player accepts it only from the player before them.

1. **Shuffle phase.** Each player shuffles the whole deck and encrypts every
   card with one *shuffle key*.
2. **Lock phase.** Each player removes their shuffle key and encrypts each deal
   position `p` with its own *card key* `k[p]`.
3. The player who performs the last lock step sends the final deck to everyone.

Every player ends with N+1 secret keys: one shuffle key, no longer needed, and
one card key per deal position.

**Why two phases.** Revealing a card must only ever give away the key for that
one card. If one key covered the whole deck, revealing any card would expose
that layer for every card. But a key per card cannot be applied while the deck
is still being shuffled, because the cards move. So the deck is shuffled first
under one key per player, and only once the order is final does each player
swap that key for one key per position.

**Checks.**

- The deck ID is checked on every message, so requests from an earlier hand
  cannot be replayed into this one.
- Each step must come from the player who owns it and from the previous step's
  player. The final deck is accepted only from the last lock step's player, and
  only after this peer has done its own lock step.
- During the shuffle phase every card carries the same keys, so a repeated value
  means a duplicated card, and the deck is rejected.
- All shuffles and keys use the browser's secure random generator.
- Deck messages carry a transfer ID, are acknowledged, and are retried up to
  four times. Receivers ignore a retried transfer they already applied.

## Revealing a card

To reveal the card at position `p`, a player asks every other player for their
key `k[p]`, adds their own, and removes them all from the final deck's value at
`p`. The cipher is commutative, so the keys are collected in parallel and
removed in any order.

**Requests name a position, never a value.** An earlier version asked peers to
decrypt a value the requester supplied. A requester could send `0` and get the
peer's key back. Now a peer only ever hands out its key for a named position,
so there is nothing to forge.

**Who gets which key.** Positions below `2n` are hole cards, dealt round-robin
(`order[p % n]`). The next positions are the board.

- Hole card: the key goes only to its owner.
- Board card: the key goes to any player at the table.
- Showdown: hole-card keys go to anyone, but only for players who have not
  folded, and only once this peer's own replay has reached the showdown. This
  check is what stops a player from claiming "showdown" mid-hand to see
  everyone's cards. A request that arrives before this peer has caught up
  waits for it instead of being refused, and requests are still answered after
  this peer has finished its own showdown.

If a card fails to decrypt, the requester leaves the game, because some player
sent a wrong key. If the wrong key was one rebuilt for a player who left, the
hand is cancelled instead (see [When a player leaves](#when-a-player-leaves)).

## The cipher

All encryption goes through `P2PEngine.cipher`, which must be commutative. It is
currently **XOR**, as a deliberate placeholder. SRA (`m^e mod P`) and elliptic
curves were tried. A 2048-bit SRA operation takes about 110 ms, which adds up
over a 130-card deck passed around the table twice. For a proof of concept,
that cost isn't worth it.

XOR is linear, which causes known weaknesses that belong to the cipher, not to
the protocol:

- Anyone who saw the deck after the shuffle phase can read every card once they
  learn one.
- A missing or wrong key is trivial to forge.

Swapping in a non-linear commutative cipher such as SRA changes `XorDeckCipher`
only; the protocol stays the same.

## Game state without a server

Every player keeps their own copy of the game state. Moves (fold, check, call,
raise) carry a revision number. A player sends their move to everyone, then
applies it locally. Each peer applies moves strictly in revision order and
checks that it is the mover's turn. Every peer applies the same moves in the
same order, so they all reach the same state.

Rules in the demo are kept simple:

- Everyone starts with 200 chips, and chips carry over from hand to hand.
- Blinds are 5/10, and a raise is a fixed +20. A player who cannot cover a
  blind posts what they have and is all-in.
- The pot is split into side pots by how much each player put in. A player
  who is all-in for less can only win that much from each opponent. Chips
  nobody else matched go back to the player who bet them.
- The dealer button rotates each hand.
- The hand evaluator handles five of a kind, the A-2-3-4-5 straight, and the
  royal flush. It explains why the winner won, down to the kicker, and who
  took each side pot.
- A cancelled hand changes nobody's chips.

### Running out of chips: spectators

A player left with no chips at the end of a hand is **out of the game**. Every
peer replays the same hand, so every peer knocks out the same players at the
same moment, without a message.

- **Knocked-out players are left out of every later deal.** Each hand already
  starts with a fresh deck, shuffled and encrypted by the players in that
  hand. Dealing the next hand to the remaining players rebuilds and
  re-encrypts the deck without the knocked-out player, so no cards need to be
  burnt or carried over.
- **They can stay as spectators.** The leader names them as *observers* of the
  next deck. Observers receive the deck order and the final encrypted deck,
  and every move, so they replay the game like everyone else. They hold no
  keys and take no part in the shuffle.
- **Spectators see what is public, nothing more.** Players send them keys for
  board cards and for the hands shown at showdown, but never for hole cards.
  They hold no key shares, do not vote on departures, and the next hand does
  not wait for them.
- **The game ends** when only one player with chips is left at the table.

## When a player leaves

The goal is that the hand continues as long as most players are still there.

### Detecting and agreeing on a departure

A peer counts a player as lost when their connection closes or errors, or when
nothing has arrived from them for 15 seconds (three missed heartbeats). It then
votes that the player has left. The table treats a player as gone once a
majority of the seats have voted, `t = n // 2 + 1`, or every other remaining
player if fewer than `t` are left. A single peer's lost connection is not
enough, because it could be that peer's own network that failed.

Needing a majority is also what makes a network split safe. If five players
split into a group of three and a group of two, the three agree that the
other two left and carry on. The two can never reach three votes, so they
cannot remove anyone or rebuild anyone's keys. Once they notice the others are
unreachable, they cancel the hand on their side.

A timeout alone no longer makes a player leave the game: being unreachable is
not the same as being dishonest. Only a card that fails to decrypt does.

### Backing up keys with threshold secret sharing

A player who leaves takes their card keys with them, and without those keys the
board cannot be opened. So after the ceremony, each player splits each of their
**board-card keys** into shares with Shamir's secret sharing and gives one share
to every other player.

- A key is the constant term of a random polynomial of degree `t - 1`. Each
  holder gets one point on it, with x = their seat index + 1.
- Any `t` shares rebuild the key with Lagrange interpolation. Fewer than `t`
  shares reveal nothing about it.
- Arithmetic is done modulo `4294967311`, the smallest prime above 2^32, so
  every 32-bit key fits. It uses `BigInt`.
- This is the same polynomial code as Reed–Solomon, which QR codes use to
  survive damage. When more than `t` shares arrive, every combination of `t` is
  tried and the polynomial that most shares agree with wins. This corrects up to
  `(shares - t) / 2` wrong shares instead of silently producing a wrong key.

Design choices:

- **Only the 5 board keys are shared, not hole-card keys.** Shared hole-card
  keys would let any majority look at a player's hand. Hole cards don't need
  backup anyway: when a player draws their hole cards they receive every other
  player's key for them, and they keep those keys. If someone leaves, the
  card's owner hands over the missing key at showdown.
- **Shares are released only after the table agrees the player has left.**
  Otherwise a majority could rebuild a present player's keys at will.
- **No sharing with two players.** The survivor would hold every share. In a
  two-player hand, if one leaves the other wins.
- **The threshold is a majority** (`n // 2 + 1`). This trades off against
  collusion: a majority working together could rebuild board keys early. With
  three players, any two can see the board early.

### What happens to the hand

- A player who left folds when their turn comes. Every peer folds them at the
  same point in the move sequence, so their copies of the game state still
  match.
- At showdown, a player who left forfeits, since they cannot show their cards.
- If only one player is left in the hand, they win the pot.

The hand is **cancelled**, and nobody's chips change, if:

- someone leaves while the deck is being shuffled, or before a new deck
  arrives;
- someone leaves while hole cards are still being drawn, because the owner does
  not yet hold the missing key;
- a key cannot be rebuilt because fewer than `t` players are left, or a rebuilt
  key does not open its card;
- players are unreachable but too few are left to agree they have gone.

The hand is not cancelled just because fewer than `t` players remain: it is
cancelled only when a card actually cannot be opened. A cancel message from
another player is accepted only if someone has really left, so it cannot be
used to void a hand that is going badly.

### The leader

The leader only matters between hands: they pick the seat order, start the deck
ceremony, and deal the next hand once everyone is ready. The leader is defined
as **the first seat still at the table with chips**. When the leader leaves or
runs out of chips, every peer already knows who the next leader is, without
exchanging any message. The
next hand is dealt to the players who remain, in their original seat order.
Players send their "ready for the next hand" message again whenever the leader
changes.

## Limitations

- **XOR is not secure encryption** (see [The cipher](#the-cipher)).
- **Bad keys go unattributed.** A player who sends a wrong key makes the card
  fail to decrypt, but nobody can tell who cheated. Publishing all keys after
  the hand would allow an audit.
- **Board keys are handed out on request at any time.** Nothing stops a player
  from asking for the turn or river early.
- **Shares are not verifiable.** Without Feldman verifiable secret sharing, a
  player can hand out bad shares; this is only caught, or corrected, when the
  key is rebuilt.
- **A majority has power.** A majority working together can see the board
  early, or vote out a player who is still connected.
- **Moves can be partly delivered.** If a player drops while their last move
  has reached only some peers, the peers' copies of the game state can differ.
- **No authenticated membership.** Messages are not signed, peer discovery is
  prototype-level, and players cannot rejoin a game in progress.
