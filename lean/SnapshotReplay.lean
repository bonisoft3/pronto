import Snapshot

open Lean Snapshot

structure Probe where
  cut : Cut
  versions : List Version
  pgVisible : List Bool
  currentXid : Option Nat
  total : Nat
  counted : Bool
  deriving FromJson

def check (p : Probe) : Except String (Nat × Nat) := do
  unless p.versions.map (fun v => visible p.cut v.xid) == p.pgVisible do
    throw "snapshot visibility differs from PostgreSQL"
  let row := current p.cut p.versions
  unless row.map Version.xid == p.currentXid do
    throw "snapshot selected the wrong version"
  unless (row.map Version.active).getD false == p.counted do
    throw "snapshot contribution differs from the private receipt"
  let r : Receipt := ⟨p.total, p.counted⟩
  return (overlay r false, overlay r true)

private def delayed : Probe :=
  ⟨⟨950, [948]⟩, [⟨957, false⟩, ⟨948, true⟩], [false, false], none, 1, false⟩

#guard (check delayed).toOption == some (1, 2)
#guard (check { delayed with cut := ⟨950, []⟩ }).toOption == none
#guard (check { delayed with currentXid := some 948 }).toOption == none
#guard (check { delayed with counted := true }).toOption == none

def main : IO Unit := do
  let line ← (← IO.getStdin).getLine
  let probes : List Probe ← IO.ofExcept (Json.parse line >>= fromJson?)
  IO.println (toJson (← IO.ofExcept (probes.mapM check))).compress
