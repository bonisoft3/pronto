import CountFold

namespace Snapshot

open CountFold

structure Cut where
  upper : Nat
  running : List Nat
  deriving Lean.FromJson

def visible (cut : Cut) (xid : Nat) : Bool :=
  decide (xid < cut.upper) && !cut.running.contains xid

-- Only top-level writes eventually known to have committed are candidates.
structure Write where
  xid : Nat
  commit : Nat

def capture (writes : List Write) (atTime upper : Nat) : Cut :=
  ⟨upper, (writes.filter (fun w => decide (w.xid < upper ∧ atTime < w.commit))).map Write.xid⟩

theorem visibility (writes : List Write) (w : Write) (atTime upper : Nat)
    (known : w ∈ writes)
    (unique : ∀ v ∈ writes, v.xid = w.xid → v.commit = w.commit)
    (bound : w.commit ≤ atTime → w.xid < upper) :
    visible (capture writes atTime upper) w.xid = true ↔ w.commit ≤ atTime := by
  simp [visible, capture, List.mem_map]
  constructor
  · rintro ⟨below, missing⟩
    by_cases earlier : w.commit ≤ atTime
    · exact earlier
    · exact False.elim (missing w known below (by omega) rfl)
  · intro earlier
    refine ⟨bound earlier, ?_⟩
    intro v member _ later same
    have := unique v member same
    omega

-- Newest first, for one natural key. An inactive version is a tombstone.
structure Version where
  xid : Nat
  active : Bool
  deriving Lean.FromJson

def current (cut : Cut) (history : List Version) : Option Version :=
  history.find? (fun v => visible cut v.xid)

theorem included (cut : Cut) (before after : List Version) (v : Version)
    (newer : ∀ x ∈ before, visible cut x.xid = false) (seen : visible cut v.xid = true) :
    current cut (before ++ v :: after) = some v := by
  induction before with
  | nil => simp [current, seen]
  | cons x xs ih =>
    have skip := newer x (by simp)
    have tail := ih (by intro y hy; exact newer y (by simp [hy]))
    simp [current, skip] at tail ⊢
    exact tail

structure Public where
  total : Nat
  watermark : Nat

def summarize (cut : Cut) (writers : List Nat) : Public :=
  let counted := writers.filter (visible cut)
  ⟨counted.length, counted.foldl max 0⟩

-- Three distinct readers each insert once. Two possible snapshots expose
-- the same count and maximum and disagree about the same acknowledged row.
theorem no_public_decider :
    ¬ ∃ decideInclusion : Public → Nat → Bool,
      ∀ cut : Cut, decideInclusion (summarize cut [101, 102, 103]) 101 = visible cut 101 := by
  rintro ⟨f, correct⟩
  have a : f ⟨2, 103⟩ 101 = false := correct ⟨104, [101]⟩
  have b : f ⟨2, 103⟩ 101 = true := correct ⟨104, [102]⟩
  simp [a] at b

structure Receipt where
  total : Nat
  counted : Bool

def receipt (rows : List Pair) (key : Pair) : Receipt :=
  ⟨count rows key.group, rows.contains key⟩

def overlay (r : Receipt) (intent : Bool) : Nat :=
  adjust r.total r.counted intent

theorem overlay_correct (rows : List Pair) (key : Pair) (intent : Bool) (h : rows.Nodup) :
    overlay (receipt rows key) intent = count (update rows key intent) key.group := by
  have eq := congrFun (delta_correct rows key intent h) key.group
  simpa [delta, overlay, receipt] using eq

theorem no_public_overlay :
    ¬ ∃ showCount : Public → Nat → Nat,
      ∀ cut : Cut, let p := summarize cut [101, 102, 103]
        showCount p 101 = overlay ⟨p.total, visible cut 101⟩ true := by
  rintro ⟨f, correct⟩
  have a : f ⟨2, 103⟩ 101 = 3 := correct ⟨104, [101]⟩
  have b : f ⟨2, 103⟩ 101 = 2 := correct ⟨104, [102]⟩
  omega

#guard visible ⟨4, [1]⟩ 1 == false
#guard visible ⟨4, []⟩ 4 == false
#guard (current ⟨4, []⟩ [⟨3, false⟩, ⟨1, true⟩]).map Version.active == some false

end Snapshot
