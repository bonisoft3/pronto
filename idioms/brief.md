# Idioms

Seven small screens, each the least a pure pronto app needs to show one thing
working. They exist to be copied from.

## Data

A counter, a todo list that survives a reload, a five-by-five board of lights,
a timer with a die, a difficulty picked from three buttons, a four-by-four
board of tiles that open in a cascade, and a scrollable feed that loads ten
more entries as the reader reaches the end.

## Screens

- **Counter** — two buttons step a number.
- **Todo** — add a task, tick it off, remove it.
- **Lights out** — pressing a light flips it and its four neighbours; the board
  counts the moves and the lights still lit.
- **Timer** — start and pause a clock that counts seconds; roll a die.
- **Difficulty** — three buttons pick Easy, Medium or Hard; the chosen one
  shows pressed.
- **Cascade** — opening a blank tile opens every tile it touches, and those
  open the tiles they touch in turn; a right click flags a tile, which stays
  closed.
- **Feed** — scrolling to the end reveals the next ten entries without a hatch.

## Behavior

Everything happens in the reader's browser and the same presses give the same
screens, rolls included when the page is opened with a seed.

![[acceptance]]

## Out of scope

Accounts, sharing, and anything that needs a server.
