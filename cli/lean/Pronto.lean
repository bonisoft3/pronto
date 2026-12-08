/-!
The framework theorem of the proven Cortex record, in core Lean 4.

The model assumes what the record lists under "What pronto must make true".
App-level correctness is detected, not enforced: a check is a predicate over
one commit — the state before, the event, the state after — kept as a
violation view indexed by ledger position and maintained per commit. State
invariants, chart arrows and overdue deadlines are all checks. Only the
settlement of effects is enforced, and what an effect does in the world holds
as far as its sink keeps the level it declares.

A commit is named by how it splits the ledger: in `a ++ e :: b` the commit is
`e`, at position `a.length`, taking `fold a` to `update (fold a) e`.
-/

namespace Pronto

/-- An app as the framework sees it: `S` state, `E` recorded events. -/
structure App (S E : Type) where
  seed : S
  update : S → E → S

variable {S E K C L G H I V W F : Type}

def run (A : App S E) (s : S) (ℓ : List E) : S := ℓ.foldl A.update s

def fold (A : App S E) (ℓ : List E) : S := run A A.seed ℓ

theorem run_append (A : App S E) (s : S) (p r : List E) :
    run A s (p ++ r) = run A (run A s p) r := by
  simp [run, List.foldl_append]

theorem fold_snoc (A : App S E) (a : List E) (e : E) :
    fold A (a ++ [e]) = A.update (fold A a) e := by
  simp [fold, run]

theorem snoc_cases : ∀ l : List E, l = [] ∨ ∃ a e, l = a ++ [e]
  | [] => .inl rfl
  | x :: l =>
      match snoc_cases l with
      | .inl h => .inr ⟨[], x, by simp [h]⟩
      | .inr ⟨a, e, h⟩ => .inr ⟨x :: a, e, by simp [h]⟩

/-! ## Detected: every check, at every commit, forever -/

/-- The engine's violation view for one check: at each commit, the rows of
the violation query on the state before, the event and the state after. -/
def Maintains (A : App S E) (violations : S → E → S → List W)
    (shown : List E → Nat → List W) : Prop :=
  ∀ a e b, shown (a ++ e :: b) a.length =
    violations (fold A a) e (A.update (fold A a) e)

/-- Detection, given the view hypothesis: at a commit a tier has seen, an
engine at that tier's position or any later one shows no violation exactly
when the check held there. A longer ledger changes nothing. -/
theorem detects (A : App S E) (P : S → E → S → Prop)
    (violations : S → E → S → List W)
    (hv : ∀ s e s', violations s e s' = [] ↔ P s e s')
    (shown : List E → Nat → List W) (hm : Maintains A violations shown)
    (a : List E) (e : E) (b r : List E) :
    shown ((a ++ e :: b) ++ r) a.length = [] ↔
      P (fold A a) e (A.update (fold A a) e) := by
  have e1 : (a ++ e :: b) ++ r = a ++ e :: (b ++ r) := by simp
  rw [e1, hm]
  exact hv _ _ _

/-- An engine's successive views of the ledger only ever extend. -/
theorem grows_le (seen : Nat → List E) (grows : ∀ t, ∃ r, seen (t + 1) = seen t ++ r)
    (t₀ : Nat) : ∀ d, ∃ r, seen (t₀ + d) = seen t₀ ++ r
  | 0 => ⟨[], by simp⟩
  | d + 1 => by
      have ⟨r, hr⟩ := grows_le seen grows t₀ d
      have ⟨r', hr'⟩ := grows (t₀ + d)
      exact ⟨r ++ r', by rw [← Nat.add_assoc, hr', hr, List.append_assoc]⟩

/-- Eventual consistency, conditional on arrival. If an engine whose view of
the ledger only grows ever covers a tier's position `p`, then from that moment
on it agrees with the check at every commit of `p`. That it arrives is the
hypothesis `covers`; an engine that stalls shows nothing. -/
theorem eventually_detected (A : App S E) (P : S → E → S → Prop)
    (violations : S → E → S → List W)
    (hv : ∀ s e s', violations s e s' = [] ↔ P s e s')
    (shown : List E → Nat → List W) (hm : Maintains A violations shown)
    (seen : Nat → List E) (grows : ∀ t, ∃ r, seen (t + 1) = seen t ++ r)
    (p : List E) (covers : ∃ t₀ r, seen t₀ = p ++ r) :
    ∃ t₀, ∀ t, t₀ ≤ t → ∀ a e b, p = a ++ e :: b →
      (shown (seen t) a.length = [] ↔ P (fold A a) e (A.update (fold A a) e)) := by
  have ⟨t₀, r, h0⟩ := covers
  refine ⟨t₀, fun t ht a e b hp => ?_⟩
  have ⟨d, hd⟩ := Nat.le.dest ht
  have ⟨r', hr'⟩ := grows_le seen grows t₀ d
  have hseen : seen t = (a ++ e :: b) ++ (r ++ r') := by
    rw [← hd, hr', h0, hp, List.append_assoc]
  rw [hseen]
  exact detects A P violations hv shown hm a e b (r ++ r')

/-- An empty violation view certifies a state invariant at every position. -/
theorem clean_means_good (A : App S E) (Q : S → Prop) (hseed : Q A.seed)
    (violations : S → E → S → List W)
    (hv : ∀ s e s', violations s e s' = [] ↔ Q s')
    (shown : List E → Nat → List W) (hm : Maintains A violations shown)
    (ℓ : List E) (hclean : ∀ a e b, ℓ = a ++ e :: b → shown ℓ a.length = [])
    (p r : List E) (hp : ℓ = p ++ r) : Q (fold A p) := by
  rcases snoc_cases p with h | ⟨a, e, h⟩
  · rw [h]; exact hseed
  · have hℓ : ℓ = a ++ e :: r := by rw [hp, h]; simp
    have hc := hclean a e r hℓ
    rw [hℓ, hm] at hc
    rw [h, fold_snoc]
    exact (hv _ _ _).mp hc

/-- A broken state invariant has a first commit: every position up to it was
good and the one after it was not. -/
theorem first_violation (A : App S E) (Q : S → Prop) :
    ∀ (ℓ : List E) (s : S), Q s → ¬ Q (run A s ℓ) →
      ∃ p e r, ℓ = p ++ e :: r
        ∧ (∀ a b, p = a ++ b → Q (run A s a))
        ∧ ¬ Q (run A s (p ++ [e]))
  | [], _, hs, hn => absurd hs hn
  | e :: ℓ, s, hs, hn => by
      by_cases h : Q (A.update s e)
      · have ⟨p, e', r, hl, hp, hq⟩ := first_violation A Q ℓ _ h hn
        refine ⟨e :: p, e', r, by rw [hl]; rfl, ?_, hq⟩
        intro a b hab
        cases a with
        | nil => exact hs
        | cons x a' =>
            have hx : e = x ∧ p = a' ++ b := by simpa using hab
            rw [← hx.1]
            exact hp a' b hx.2
      · refine ⟨[], e, ℓ, rfl, ?_, h⟩
        intro a b hab
        cases a with
        | nil => exact hs
        | cons x a' => simp at hab

/-- If a state invariant is broken at a tier's position, an engine there or
later shows a violation at the first commit that broke it. -/
theorem traced (A : App S E) (Q : S → Prop) (hseed : Q A.seed)
    (violations : S → E → S → List W)
    (hv : ∀ s e s', violations s e s' = [] ↔ Q s')
    (shown : List E → Nat → List W) (hm : Maintains A violations shown)
    (p r : List E) (hbad : ¬ Q (fold A p)) :
    ∃ a e b, p = a ++ e :: b
      ∧ (∀ a₁ a₂, a = a₁ ++ a₂ → Q (fold A a₁))
      ∧ shown (p ++ r) a.length ≠ [] := by
  have ⟨a, e, b, hp, hok, hno⟩ := first_violation A Q p A.seed hseed hbad
  refine ⟨a, e, b, hp, hok, ?_⟩
  intro hc
  rw [hp] at hc
  have hq := (detects A (fun _ _ s' => Q s') violations hv shown hm a e b r).mp hc
  have hno' : ¬ Q (fold A (a ++ [e])) := hno
  rw [fold_snoc] at hno'
  exact hno' hq

/-- Single writer: for an invariant over one field alone, when only `mine`
events change that field, the first commit that broke it is the writer's. -/
theorem origin_is_writer (A : App S E) (own : S → F) (mine : E → Prop)
    (hw : ∀ s e, ¬ mine e → own (A.update s e) = own s)
    (good : F → Prop) (hseed : good (own A.seed))
    (p : List E) (hbad : ¬ good (own (fold A p))) :
    ∃ a e b, p = a ++ e :: b ∧ mine e
      ∧ (∀ a₁ a₂, a = a₁ ++ a₂ → good (own (fold A a₁)))
      ∧ ¬ good (own (A.update (fold A a) e)) := by
  have ⟨a, e, b, hp, hok, hno⟩ :=
    first_violation A (fun s => good (own s)) p A.seed hseed hbad
  have hok' : good (own (fold A a)) := hok a [] (by simp)
  have hno' : ¬ good (own (fold A (a ++ [e]))) := hno
  rw [fold_snoc] at hno'
  refine ⟨a, e, b, hp, ?_, hok, hno'⟩
  apply Classical.byContradiction
  intro hm
  rw [hw _ _ hm] at hno'
  exact hno' hok'

/-! ## The chart is a check on the edges -/

inductive Reach (R : C → C → Prop) : C → C → Prop
  | refl (c : C) : Reach R c c
  | step {c c' c'' : C} : R c c' → Reach R c' c'' → Reach R c c''

/-- The chart's check: a commit leaves the configuration alone, or an arrow
fires on this event from this state. -/
def OnArrow (cfg : S → C) (fires : S → E → S → Prop) (s : S) (e : E) (s' : S) : Prop :=
  cfg s = cfg s' ∨ fires s e s'

/-- A ledger with no chart violation only ever followed arrows. -/
theorem clean_chart (A : App S E) (cfg : S → C) (fires : S → E → S → Prop)
    (R : C → C → Prop) (hgraph : ∀ s e s', fires s e s' → R (cfg s) (cfg s')) :
    ∀ (ℓ : List E) (s : S),
      (∀ a e b, ℓ = a ++ e :: b →
        OnArrow cfg fires (run A s a) e (A.update (run A s a) e)) →
      Reach R (cfg s) (cfg (run A s ℓ))
  | [], s, _ => Reach.refl _
  | e :: ℓ, s, h => by
      have h0 : OnArrow cfg fires s e (A.update s e) := h [] e ℓ rfl
      have ih : Reach R (cfg (A.update s e)) (cfg (run A s (e :: ℓ))) :=
        clean_chart A cfg fires R hgraph ℓ (A.update s e) (fun a e' b hl =>
          h (e :: a) e' b (by rw [hl]; rfl))
      cases h0 with
      | inl heq => rw [heq]; exact ih
      | inr hf => exact Reach.step (hgraph _ _ _ hf) ih

/-- One row of a chart: from a configuration, on an event label, under a
guard, to a configuration. XState enumerates these at generate time. -/
structure Arrow (C L G : Type) where
  source : C
  on : L
  guard : G
  target : C

def Arrow.fires [DecidableEq C] [DecidableEq L] (holds : G → S → Bool)
    (cfg : S → C) (label : E → L) (a : Arrow C L G) (s : S) (e : E) (s' : S) : Bool :=
  decide (a.source = cfg s) && decide (a.on = label e) && holds a.guard s
    && decide (a.target = cfg s')

/-- The one violation query every chart shares: the moves no arrow row
fires for, on this event, from this state. -/
def chartViolations [DecidableEq C] [DecidableEq L] (holds : G → S → Bool)
    (cfg : S → C) (label : E → L) (arrows : List (Arrow C L G))
    (s : S) (e : E) (s' : S) : List (C × L × C) :=
  if cfg s = cfg s' ∨ arrows.any (fun a => a.fires holds cfg label s e s') = true
  then [] else [(cfg s, label e, cfg s')]

/-- That query is the chart's check, for every chart. -/
theorem chartViolations_spec [DecidableEq C] [DecidableEq L] (holds : G → S → Bool)
    (cfg : S → C) (label : E → L) (arrows : List (Arrow C L G))
    (s : S) (e : E) (s' : S) :
    chartViolations holds cfg label arrows s e s' = [] ↔
      OnArrow cfg (fun s e s' => ∃ a, a ∈ arrows ∧ a.fires holds cfg label s e s' = true)
        s e s' := by
  unfold chartViolations OnArrow
  split <;> simp_all [List.any_eq_true]

/-! ## Enforced: the ledger's side of an effect -/

/-- What the sequencer checks before admitting a commit after the prefix `a`:
an outcome settles a key some earlier commit requested and none has settled.
Requested and settled are read off the ledger, never off app state. -/
def Fresh (req out : E → Option K) (a : List E) (e : E) : Prop :=
  ∀ k, out e = some k →
    (∃ x, x ∈ a ∧ req x = some k) ∧ ¬ ∃ x, x ∈ a ∧ out x = some k

def Admitted (req out : E → Option K) (ℓ : List E) : Prop :=
  ∀ a e b, ℓ = a ++ e :: b → Fresh req out a e

/-- A tier that has seen a prefix of the ledger has seen an admitted ledger. -/
theorem admitted_prefix (req out : E → Option K) (p r : List E)
    (h : Admitted req out (p ++ r)) : Admitted req out p :=
  fun a e b hp => h a e (b ++ r) (by rw [hp]; simp)

/-- No effect has two outcomes in the ledger. -/
theorem one_outcome (req out : E → Option K) (ℓ a b c : List E) (e₁ e₂ : E) (k : K)
    (h : Admitted req out ℓ) (hℓ : ℓ = (a ++ e₁ :: b) ++ e₂ :: c)
    (h1 : out e₁ = some k) (h2 : out e₂ = some k) : False :=
  (h (a ++ e₁ :: b) e₂ c hℓ k h2).2 ⟨e₁, by simp, h1⟩

/-- The world answers only what was asked: an outcome settles an effect that
an earlier commit requested. -/
theorem outcome_was_requested (req out : E → Option K) (ℓ a b : List E) (e : E) (k : K)
    (h : Admitted req out ℓ) (hℓ : ℓ = a ++ e :: b) (ho : out e = some k) :
    ∃ x, x ∈ a ∧ req x = some k :=
  (h a e b hℓ k ho).1

/-! ## Declared: the world's side of an effect

Delivery is at least once: the Airlock may dispatch a requested effect any
number of times before an outcome is recorded. A sink that declares itself
idempotent by key turns those dispatches into a set. -/

/-- A sink idempotent by key: a key it has acted on is not acted on again. -/
def sinkApply [DecidableEq K] (done : List K) (k : K) : List K :=
  if k ∈ done then done else k :: done

/-- What happened in the world after a sequence of dispatches. -/
def world [DecidableEq K] (dispatches : List K) : List K :=
  dispatches.foldl sinkApply []

theorem sink_keeps_once [DecidableEq K] (k : K) :
    ∀ (ds done : List K), done.count k ≤ 1 → (ds.foldl sinkApply done).count k ≤ 1
  | [], _, h => h
  | d :: ds, done, h => by
      apply sink_keeps_once k ds
      unfold sinkApply
      split
      · exact h
      · rename_i hd
        by_cases hk : d = k
        · subst hk
          simp [List.count_eq_zero_of_not_mem hd]
        · simpa [List.count_cons, hk] using h

/-- Under an idempotent sink, an effect happens at most once in the world
however many times it is dispatched. -/
theorem once_in_world [DecidableEq K] (k : K) (dispatches : List K) :
    (world dispatches).count k ≤ 1 :=
  sink_keeps_once k dispatches [] (by simp)

theorem world_sub [DecidableEq K] (k : K) :
    ∀ (ds done : List K), k ∈ ds.foldl sinkApply done → k ∈ done ∨ k ∈ ds
  | [], _, h => .inl h
  | d :: ds, done, h => by
      rcases world_sub k ds (sinkApply done d) h with h1 | h2
      · unfold sinkApply at h1
        split at h1
        · exact .inl h1
        · rcases List.mem_cons.mp h1 with h3 | h3
          · exact .inr (by simp [h3])
          · exact .inl h3
      · exact .inr (List.mem_cons_of_mem _ h2)

/-- Nothing happens in the world before the ledger asks for it. A dispatch
carries the prefix of the ledger the Airlock had seen; given an Airlock that
dispatches only what that prefix requested, every effect in the world was
dispatched after its request was committed. -/
theorem world_was_asked [DecidableEq K] (req : E → Option K) (ℓ : List E)
    (dispatches : List (List E × K))
    (hdisp : ∀ d, d ∈ dispatches →
      (∃ r, ℓ = d.1 ++ r) ∧ ∃ x, x ∈ d.1 ∧ req x = some d.2)
    (k : K) (hk : k ∈ world (dispatches.map Prod.snd)) :
    ∃ d, d ∈ dispatches ∧ d.2 = k
      ∧ (∃ r, ℓ = d.1 ++ r) ∧ ∃ x, x ∈ d.1 ∧ req x = some k := by
  rcases world_sub k (dispatches.map Prod.snd) [] hk with h | h
  · simp at h
  · have ⟨d, hd, hdk⟩ := List.mem_map.mp h
    have ⟨hpre, x, hx, hreq⟩ := hdisp d hd
    exact ⟨d, hd, hdk, hpre, x, hx, hdk ▸ hreq⟩

/-! ## Optimistic state is a recomputation -/

/-- A tier holds a confirmed prefix of the ledger, every event it has
proposed, and the ids the sequencer refused. -/
structure Tier (E I : Type) where
  confirmed : List E
  proposed : List E
  refused : List I

/-- What is still pending: proposals the ledger has neither echoed nor
refused, by id. -/
def Tier.pending [DecidableEq I] (id : E → I) (t : Tier E I) : List E :=
  t.proposed.filter (fun e =>
    decide (id e ∉ t.confirmed.map id) && decide (id e ∉ t.refused))

/-- A tier's state is never patched: it is the confirmed fold with the
pending events replayed on top. -/
def Tier.state [DecidableEq I] (A : App S E) (id : E → I) (t : Tier E I) : S :=
  run A (fold A t.confirmed) (t.pending id)

/-- A confirmed event is not replayed: nothing pending is already confirmed. -/
theorem pending_not_confirmed [DecidableEq I] (id : E → I) (t : Tier E I) (e : E)
    (h : e ∈ t.pending id) : id e ∉ t.confirmed.map id := by
  simp only [Tier.pending, List.mem_filter, Bool.and_eq_true, decide_eq_true_eq] at h
  exact h.2.1

/-- Distinct proposals are replayed at most once while pending: when proposal
ids are distinct, so are the ids still pending. -/
theorem pending_ids_distinct [DecidableEq I] (id : E → I) (t : Tier E I)
    (h : (t.proposed.map id).Nodup) : ((t.pending id).map id).Nodup :=
  h.sublist (List.filter_sublist.map id)

/-- What a tier shows is what the ledger will be if its pending events are
admitted next. -/
theorem tier_predicts [DecidableEq I] (A : App S E) (id : E → I) (t : Tier E I) :
    t.state A id = fold A (t.confirmed ++ t.pending id) := by
  simp [Tier.state, fold, run_append]

/-- Once every proposal is echoed or refused, a tier is exactly its position
in the ledger, so two such tiers at one position agree. -/
theorem tier_quiet [DecidableEq I] (A : App S E) (id : E → I) (t : Tier E I)
    (h : ∀ e, e ∈ t.proposed → id e ∈ t.confirmed.map id ∨ id e ∈ t.refused) :
    t.state A id = fold A t.confirmed := by
  have hp : t.pending id = [] := by
    simp only [Tier.pending, List.filter_eq_nil_iff, Bool.and_eq_true,
      decide_eq_true_eq]
    intro e he hc
    rcases h e he with h1 | h2
    · exact hc.1 h1
    · exact hc.2 h2
  simp [Tier.state, hp, run]

/-! ## Quiescence

Between two recorded events a commit runs internal steps to completion:
`always` arrows and signals raised from one machine to another. Every machine
declares fuel and every internal step spends one, so propagation ends by
construction; ending with a step still enabled is a violation like any other.
The loop that never ends is the outer one, driven by people, sinks and the
ticker, and it is outside the model. -/

/-- Run internal steps until none is enabled or the fuel `n` is spent. -/
def settle (step : S → Option S) : Nat → S → S
  | 0, s => s
  | n + 1, s =>
      match step s with
      | none => s
      | some s' => settle step n s'

/-- The fuel check: propagation stopped with an internal step still enabled. -/
def Exhausted (step : S → Option S) (n : Nat) (s : S) : Prop :=
  step (settle step n s) ≠ none

/-- A rank every internal step lowers, and fuel to cover it, mean the fuel
check never fires. Finding such a rank ahead of time is an optimization: it
shows at generate time what fuel would show at run time. -/
theorem settles (step : S → Option S) (rank : S → Nat)
    (hdec : ∀ s s', step s = some s' → rank s' < rank s) :
    ∀ (n : Nat) (s : S), rank s ≤ n → ¬ Exhausted step n s
  | 0, s, h => by
      unfold Exhausted
      cases hs : step s with
      | none => simpa [settle] using hs
      | some s' => have := hdec s s' hs; omega
  | n + 1, s, h => by
      unfold Exhausted
      cases hs : step s with
      | none => simp [settle, hs]
      | some s' =>
          have := hdec s s' hs
          have ih := settles step rank hdec n s' (by omega)
          unfold Exhausted at ih
          simpa [settle, hs] using ih

/-! ## The framework theorem -/

/-- A tier at any position `p` of an admitted ledger has no effect with two
outcomes, reads views of one state, and for any check sees, from an engine at
`p` or later, a violation at exactly the commits where the check failed. View
maintenance is the hypotheses `hview` and `hm`. -/
theorem pronto_sound (A : App S E) (req out : E → Option K)
    (view : (S → V) → List E → V)
    (hview : ∀ q ℓ, view q ℓ = q (fold A ℓ))
    (P : S → E → S → Prop) (violations : S → E → S → List W)
    (hv : ∀ s e s', violations s e s' = [] ↔ P s e s')
    (shown : List E → Nat → List W) (hm : Maintains A violations shown)
    (p r : List E) (h : Admitted req out (p ++ r)) :
    (∀ a b c e₁ e₂ k, p = (a ++ e₁ :: b) ++ e₂ :: c →
        out e₁ = some k → out e₂ = some k → False)
    ∧ (∀ q, view q p = q (fold A p))
    ∧ (∀ a e b, p = a ++ e :: b →
        (shown (p ++ r) a.length = [] ↔ P (fold A a) e (A.update (fold A a) e))) :=
  have hp : Admitted req out p := admitted_prefix req out p r h
  ⟨fun a b c e₁ e₂ k hℓ h1 h2 => one_outcome req out p a b c e₁ e₂ k hp hℓ h1 h2,
   fun q => hview q p,
   fun a e b hpe => by
     rw [hpe]
     exact detects A P violations hv shown hm a e b r⟩

/-! ## The hypotheses can be met -/

/-- The reference engine: recompute a check's violations from the ledger.
Any engine is tested against it. -/
def recompute (A : App S E) (violations : S → E → S → List W)
    (ℓ : List E) (i : Nat) : List W :=
  match ℓ[i]? with
  | none => []
  | some e => violations (fold A (ℓ.take i)) e (A.update (fold A (ℓ.take i)) e)

/-- The view hypothesis is satisfiable for every app and every check. -/
theorem recompute_maintains (A : App S E) (violations : S → E → S → List W) :
    Maintains A violations (recompute A violations) := by
  intro a e b
  simp [recompute]

/-! ## The view hypothesis, from DBSP

The slice of DBSP (Budiu et al., VLDB 2023) the theorem leans on, with a
stream as a list whose index is the ledger position: one step per commit.
Integration and differentiation are inverse, so an engine that emits a view's
change at each commit reproduces the view at each commit; and for an additive
query over a state that is the sum of its events, that change is the query of
the event alone. Joins and aggregates are not ported. -/

/-- What DBSP needs of a group of changes. -/
class Delta (G : Type) extends Add G, Sub G where
  zero : G
  add_sub : ∀ a s : G, a + (s - a) = s
  sub_add : ∀ a d : G, (a + d) - a = d

instance : Delta Int where
  zero := 0
  add_sub := by intros; omega
  sub_add := by intros; omega

/-- Z-sets: rows with integer weights, added and subtracted pointwise. -/
instance {α : Type} : Delta (α → Int) where
  add := fun f g a => f a + g a
  sub := fun f g a => f a - g a
  zero := fun _ => 0
  add_sub := by
    intro a s; funext x
    show a x + (s x - a x) = s x
    omega
  sub_add := by
    intro a d; funext x
    show (a x + d x) - a x = d x
    omega

/-- Integration: running totals of a stream of changes. -/
def integ [Delta G] (acc : G) : List G → List G
  | [] => []
  | d :: ds => (acc + d) :: integ (acc + d) ds

/-- Differentiation: the change at each step of a stream of values. -/
def diff [Delta G] (prev : G) : List G → List G
  | [] => []
  | s :: ss => (s - prev) :: diff s ss

theorem integ_diff [Delta G] : ∀ (s : List G) (acc : G), integ acc (diff acc s) = s
  | [], _ => rfl
  | x :: xs, acc => by simp [integ, diff, Delta.add_sub, integ_diff xs x]

theorem diff_integ [Delta G] : ∀ (d : List G) (acc : G), diff acc (integ acc d) = d
  | [], _ => rfl
  | x :: xs, acc => by simp [integ, diff, Delta.sub_add, diff_integ xs (acc + x)]

/-- Causality: later changes do not alter earlier totals. -/
theorem integ_causal [Delta G] :
    ∀ (p r : List G) (acc : G), ∃ r', integ acc (p ++ r) = integ acc p ++ r'
  | [], r, acc => ⟨integ acc r, rfl⟩
  | x :: p, r, acc => by
      have ⟨r', h⟩ := integ_causal p r (acc + x)
      exact ⟨r', by simp [integ, h]⟩

/-- An additive query over running totals is the running total of the query
over the changes: the incremental form of a linear operator is itself. -/
theorem linear_inc [Delta G] [Delta H] (q : G → H)
    (hq : ∀ a b, q (a + b) = q a + q b) :
    ∀ (d : List G) (acc : G), diff (q acc) ((integ acc d).map q) = d.map q
  | [], _ => rfl
  | x :: xs, acc => by
      simp only [integ, diff, List.map_cons]
      rw [linear_inc q hq xs (acc + x), hq, Delta.sub_add]

/-- The state after each commit. -/
def statesFrom (A : App S E) (s : S) : List E → List S
  | [] => []
  | e :: ℓ => A.update s e :: statesFrom A (A.update s e) ℓ

def states (A : App S E) (ℓ : List E) : List S := statesFrom A A.seed ℓ

/-- An incremental engine for a view: the view's change at each commit. -/
def viewDeltas [Delta H] (A : App S E) (q : S → H) (ℓ : List E) : List H :=
  diff (q A.seed) ((states A ℓ).map q)

/-- Integrating what the incremental engine emits gives the view on the state
after every commit. -/
theorem inc_correct [Delta H] (A : App S E) (q : S → H) (ℓ : List E) :
    integ (q A.seed) (viewDeltas A q ℓ) = (states A ℓ).map q :=
  integ_diff _ _

/-- A state that is the sum of its events is the integral of them. -/
theorem states_integ [Delta S] (A : App S E) (δ : E → S)
    (hup : ∀ s e, A.update s e = s + δ e) :
    ∀ (ℓ : List E) (s : S), statesFrom A s ℓ = integ s (ℓ.map δ)
  | [], _ => rfl
  | e :: ℓ, s => by
      simp only [statesFrom, List.map_cons, integ, hup]
      rw [states_integ A δ hup ℓ (s + δ e)]

/-- For an additive query over such a state, each change the incremental
engine emits can be computed from its event alone. -/
theorem linear_view [Delta S] [Delta H] (A : App S E) (δ : E → S)
    (hup : ∀ s e, A.update s e = s + δ e)
    (q : S → H) (hq : ∀ a b, q (a + b) = q a + q b) (ℓ : List E) :
    viewDeltas A q ℓ = ℓ.map (fun e => q (δ e)) := by
  unfold viewDeltas states
  rw [states_integ A δ hup, linear_inc q hq]
  simp

/-- The state after the commit at position `a.length`. -/
theorem states_at (A : App S E) :
    ∀ (a : List E) (e : E) (b : List E) (s : S),
      (statesFrom A s (a ++ e :: b))[a.length]? = some (A.update (run A s a) e)
  | [], e, b, s => by simp [statesFrom, run]
  | x :: a, e, b, s => by
      simp only [List.cons_append, statesFrom, List.length_cons,
        List.getElem?_cons_succ]
      exact states_at A a e b (A.update s x)

/-- An engine that keeps a view incrementally and reads a check off it: the
view's changes are integrated to the view after each commit, and `g` turns
that value into violation rows. -/
def incShown [Delta H] (A : App S E) (q : S → H) (g : H → List W)
    (ℓ : List E) (i : Nat) : List W :=
  match (integ (q A.seed) (viewDeltas A q ℓ))[i]? with
  | none => []
  | some v => g v

/-- The bridge to detection: for a check that is a function of a view of the
state after the commit, the incremental engine meets the view hypothesis.
`g` need not be additive. -/
theorem incremental_maintains [Delta H] (A : App S E) (q : S → H) (g : H → List W) :
    Maintains A (fun _ _ s' => g (q s')) (incShown A q g) := by
  intro a e b
  have h := states_at A a e b A.seed
  simp [incShown, inc_correct, states, List.getElem?_map, h, fold]

namespace Example

/-- A balance that must not go negative, overdrawn and then repaired. -/
inductive Ev
  | deposit (n : Int)
  | withdraw (n : Int)

def bank : App Int Ev where
  seed := 0
  update := fun s e =>
    match e with
    | .deposit n => s + n
    | .withdraw n => s - n

def overdrawn (_ : Int) (_ : Ev) (s' : Int) : List Int :=
  if s' < 0 then [s'] else []

theorem overdrawn_spec (s : Int) (e : Ev) (s' : Int) :
    overdrawn s e s' = [] ↔ 0 ≤ s' := by
  unfold overdrawn
  split <;> simp_all <;> omega

def ledger : List Ev := [.deposit 5, .withdraw 7, .deposit 10]

/-- The final balance is fine. -/
example : fold bank ledger = 8 := by decide

/-- The overdraft at the second commit is shown, and only there. -/
example : recompute bank overdrawn ledger 0 = []
    ∧ recompute bank overdrawn ledger 1 = [-2]
    ∧ recompute bank overdrawn ledger 2 = [] := by decide

/-- It stays shown after the repair and after one more withdrawal. -/
example : recompute bank overdrawn (ledger ++ [.withdraw 1]) 1 = [-2] := by decide

/-- `traced` applies: a tier that saw the overdraft gets its first commit. -/
example : ∃ a e b, [Ev.deposit 5, .withdraw 7] = a ++ e :: b
    ∧ (∀ a₁ a₂, a = a₁ ++ a₂ → 0 ≤ fold bank a₁)
    ∧ recompute bank overdrawn ([.deposit 5, .withdraw 7] ++ [.deposit 10]) a.length ≠ [] :=
  traced bank (fun s => 0 ≤ s) (by decide) overdrawn overdrawn_spec _
    (recompute_maintains bank overdrawn) _ _ (by decide)

/-- `pronto_sound` applies, with no hypothesis left open. -/
example :=
  pronto_sound (K := Nat) (V := Int) bank (fun _ => none) (fun _ => none)
    (fun q ℓ => q (fold bank ℓ)) (fun _ _ => rfl)
    (fun _ _ s' => 0 ≤ s') overdrawn overdrawn_spec _
    (recompute_maintains bank overdrawn) ledger []
    (fun _ _ _ _ _ hk => nomatch hk)

/-- The incremental engine emits the balance's change at each commit, and
those changes integrate back to the balance after each commit. -/
example : viewDeltas bank id ledger = [5, -7, 10]
    ∧ integ 0 (viewDeltas bank id ledger) = [5, -2, 8] := by decide

/-- The overdraft is caught by the incremental engine too: it keeps the
balance from the changes alone, and the test for a negative balance, which is
not additive, reads that. -/
example : incShown bank id (fun v => if v < 0 then [v] else []) ledger 1 = [-2]
    ∧ incShown bank id (fun v => if v < 0 then [v] else []) ledger 2 = [] := by
  decide

end Example

end Pronto

#print axioms Pronto.pronto_sound
#print axioms Pronto.eventually_detected
#print axioms Pronto.clean_means_good
#print axioms Pronto.traced
#print axioms Pronto.origin_is_writer
#print axioms Pronto.clean_chart
#print axioms Pronto.chartViolations_spec
#print axioms Pronto.once_in_world
#print axioms Pronto.world_was_asked
#print axioms Pronto.tier_quiet
#print axioms Pronto.settles
#print axioms Pronto.inc_correct
#print axioms Pronto.linear_view
#print axioms Pronto.incremental_maintains
#print axioms Pronto.pending_ids_distinct
