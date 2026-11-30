# Lichess puzzle fixtures (D6)

Real responses from `GET https://lichess.org/api/puzzle/next` and `/api/puzzle/daily`, recorded 2026-11-30.
The puzzle database is CC0. The `game.players` and `game.pgn` fields were removed on purpose: SMB never stores
or shows the players of the source game. `puzzle.fen` is the position the solver starts from, with the solver to move.
