import Lean.Data.Json
open Lean

namespace CountFold

structure Pair where
  reader : String
  group : String
  deriving FromJson, BEq, ReflBEq, LawfulBEq

structure Observation extends Pair where
  active : Bool
  settled : Nat
  delivered : List Nat
  deriving FromJson

structure History where
  initial : List Pair
  steps : List Observation
  deriving FromJson

def update (pairs : List Pair) (key : Pair) (active : Bool) : List Pair :=
  let rest := pairs.filter (· != key)
  if active then key :: rest else rest

theorem retry (pairs : List Pair) (key : Pair) (active : Bool) :
    update (update pairs key active) key active = update pairs key active := by
  cases active <;> simp [update, List.filter_filter]

def count (pairs : List Pair) (group : String) : Nat :=
  (pairs.filter (·.group == group)).length

def adjust (total : Nat) (present active : Bool) : Nat :=
  total - (if present then 1 else 0) + (if active then 1 else 0)

theorem distinct_update (rows : List Pair) (key : Pair) (active : Bool)
    (h : rows.Nodup) : (update rows key active).Nodup := by
  have rest := h.filter (fun p => p != key)
  cases active <;> simp [update] <;> exact rest

theorem remove_count (rows : List Pair) (key : Pair) (group : String)
    (h : rows.Nodup) :
    count (rows.filter (· != key)) group +
      (if rows.contains key && key.group == group then 1 else 0) = count rows group := by
  induction rows with
  | nil => simp [count]
  | cons p ps ih =>
    obtain ⟨absent, distinct⟩ := List.nodup_cons.mp h
    specialize ih distinct
    by_cases eq : p = key
    · subst p
      have same_filter : ps.filter (· != key) = ps := by
        apply List.filter_eq_self.mpr
        intro x hx
        exact bne_iff_ne.mpr (by intro e; subst x; contradiction)
      by_cases same : key.group = group <;> simp [count, same_filter, same]
    · by_cases same : p.group = group <;>
        simp [count, eq, Ne.symm eq, same] at ih ⊢ <;> omega

def delta (rows : List Pair) (key : Pair) (active : Bool) (totals : String → Nat)
    (group : String) : Nat :=
  if key.group == group then adjust (totals group) (rows.contains key) active
  else totals group

theorem delta_correct (rows : List Pair) (key : Pair) (active : Bool) (h : rows.Nodup) :
    delta rows key active (count rows) = count (update rows key active) := by
  funext group
  have rem := remove_count rows key group h
  by_cases same : key.group = group <;> cases active <;>
    simp [delta, adjust, update, same, count] at rem ⊢ <;> omega

-- What a write's own read saw of everyone else: the evidence it stamps on its
-- row. It is a receipt from that read, so Snapshot.overlay_correct applies to it.
def others (rows : List Pair) (key : Pair) : Nat :=
  count (rows.filter (· != key)) key.group

theorem others_correct (rows : List Pair) (key : Pair) (active : Bool) :
    others rows key + (if active then 1 else 0) = count (update rows key active) key.group := by
  cases active <;> simp [others, update, count]

theorem others_receipt (rows : List Pair) (key : Pair) (h : rows.Nodup) :
    others rows key = adjust (count rows key.group) (rows.contains key) false := by
  have := remove_count rows key key.group h
  simp [others, adjust] at this ⊢
  omega

def maintain (rows : List Pair) (totals : String → Nat) :
    List (Pair × Bool) → String → Nat
  | [] => totals
  | (key, active) :: tail =>
    maintain (update rows key active) (delta rows key active totals) tail

theorem incremental_correct (events : List (Pair × Bool)) (rows : List Pair) (h : rows.Nodup) :
    maintain rows (count rows) events =
      count (events.foldl (fun rs e => update rs e.1 e.2) rows) := by
  induction events generalizing rows with
  | nil => rfl
  | cons e tail ih =>
    rcases e with ⟨key, active⟩
    rw [maintain, delta_correct rows key active h]
    exact ih _ (distinct_update rows key active h)

def agrees (history : History) : Bool := Id.run do
  let mut pairs := history.initial.eraseDups
  for step in history.steps do
    let key := step.toPair
    pairs := update pairs key step.active
    let expected := count pairs key.group
    if step.settled != expected || step.delivered.isEmpty ||
        !step.delivered.all (· == expected) then return false
  return !history.steps.isEmpty

private def peer : Pair := ⟨"other", "a"⟩
private def me : Pair := ⟨"me", "a"⟩
#guard agrees ⟨[peer, ⟨"me", "b"⟩], [⟨me, true, 2, [2]⟩, ⟨me, true, 2, [2]⟩, ⟨me, false, 1, [1]⟩]⟩
#guard !agrees ⟨[peer], [⟨me, true, 2, [2, 3, 2]⟩]⟩
#guard !agrees ⟨[peer], [⟨me, true, 1, [1]⟩]⟩

end CountFold
