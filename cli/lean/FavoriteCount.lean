import CountFold

open Lean CountFold

def decode (row : Json) : Except String (Pair × Bool) := do
  let reader ← row.getObjValAs? String "user_id"
  let group ← row.getObjValAs? String "article_id"
  let deleted ← row.getObjVal? "deleted_at"
  return (⟨reader, group⟩, deleted == Json.null)

def replay (rows : List Pair) (totals : String → Nat) : List (Pair × Bool) → Except String (List Nat)
  | [] => pure []
  | (key, active) :: changes => do
    let next := update rows key active
    let updated := delta rows key active totals
    let total := count next key.group
    unless updated key.group == total do throw "incremental mismatch"
    return total :: (← replay next updated changes)

def main : IO Unit := do
  let line ← (← IO.getStdin).getLine
  let rows : List Json ← IO.ofExcept (Json.parse line >>= fromJson?)
  let changes ← IO.ofExcept (rows.mapM decode)
  IO.println (toJson (← IO.ofExcept (replay [] (count []) changes))).compress
