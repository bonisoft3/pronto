import CountFold
import Pronto
import Lean.Data.Json

/-!
App-agnostic differential verifier for Pronto applications.

Blindly consumes standard Pronto runtime ledgers (`otlp.jsonl`, `wal.ndjson`,
`txn_trace.json`, and app-emitted `client_ledger.json`) without knowing any
application schema or domain rules, verifying every run against the theorems
proved in `Pronto.lean`.
-/

open Lean (Json)

private def optEx {α : Type} (msg : String) : Option α → Except String α
  | some a => .ok a
  | none => .error msg

private def jObjVal? (j : Json) (k : String) : Option Json :=
  j.getObjVal? k |>.toOption

private def jStr? (j : Json) (k : String) : Option String :=
  (j.getObjValAs? String k).toOption

private def jInt? (j : Json) (k : String) : Option Int :=
  match j.getObjValAs? Int k with
  | .ok n => some n
  | .error _ =>
      match jStr? j k with
      | some s => s.toInt?
      | none => none

private def jNat? (j : Json) (k : String) : Option Nat :=
  match jInt? j k with
  | some n => if n >= 0 then some n.toNat else none
  | none => none

private def jBool? (j : Json) (k : String) : Option Bool :=
  (j.getObjValAs? Bool k).toOption

private def jArr? (j : Json) (k : String) : Option (Array Json) :=
  match j.getObjVal? k with
  | .ok (.arr xs) => some xs
  | _ => none

private def otlpAttr? (span : Json) (key : String) : Option Json := do
  let attrs ← jArr? span "attributes"
  attrs.findSome? fun kv =>
    if jStr? kv "key" == some key then jObjVal? kv "value" else none

private def otlpStrAttr? (span : Json) (key : String) : Option String := do
  let v ← otlpAttr? span key
  jStr? v "stringValue"

private def otlpIntAttr? (span : Json) (key : String) : Option Int := do
  let v ← otlpAttr? span key
  jInt? v "intValue"

structure Span where
  traceId : String
  spanId : String
  name : String
  kind : String
  seq : Int
  txid : Option Int
  txid8 : Option String
  drainName : Option String
  linkSpanIds : List String
  deriving Repr

structure WalOp where
  table : String
  op : String
  pk : Json
  old? : Option Json
  new? : Option Json

structure WalTx where
  walSeq : Int
  txid : Int
  txid8 : String
  traceparent : String
  ops : List WalOp

structure TxnTraceRow where
  txid8 : String
  traceparent : String
  deriving Repr, BEq

structure DiffReport where
  passes : List String := []
  gaps : List String := []
  regressions : List String := []

def DiffReport.addPass (r : DiffReport) (msg : String) : DiffReport :=
  { r with passes := r.passes ++ [msg] }

def DiffReport.addGap (r : DiffReport) (msg : String) : DiffReport :=
  { r with gaps := r.gaps ++ [msg] }

def DiffReport.addReg (r : DiffReport) (msg : String) : DiffReport :=
  { r with regressions := r.regressions ++ [msg] }

private def mergeSortStrings (xs : List String) : List String :=
  xs.toArray.qsort (· < ·) |>.toList

private def bsearchStr (sorted : Array String) (target : String) : Bool := Id.run do
  let mut lo : Nat := 0
  let mut hi : Nat := sorted.size
  while lo < hi do
    let mid := (lo + hi) / 2
    let cur := sorted[mid]!
    if cur == target then
      return true
    else if cur < target then
      lo := mid + 1
    else
      hi := mid
  false

private def parseSpans (otlpText : String) : Except String (List Span) := do
  let lines := (otlpText.splitOn "\n").filter fun l => !l.trimAscii.toString.isEmpty
  let mut out : List Span := []
  for line in lines do
    let doc ← Json.parse line
    let rs ← optEx "missing resourceSpans" (jArr? doc "resourceSpans")
    for r in rs do
      let ss ← optEx "missing scopeSpans" (jArr? r "scopeSpans")
      for s in ss do
        let spans ← optEx "missing spans" (jArr? s "spans")
        for sp in spans do
          let traceId ← optEx "missing traceId" (jStr? sp "traceId")
          let spanId ← optEx "missing spanId" (jStr? sp "spanId")
          let name ← optEx "missing name" (jStr? sp "name")
          let kind := (otlpStrAttr? sp "pronto.kind").getD ""
          let seq ← optEx s!"missing pronto.seq on {name}" (otlpIntAttr? sp "pronto.seq")
          let links := match jArr? sp "links" with
            | none => []
            | some ls => ls.toList.filterMap fun l => jStr? l "spanId"
          out := {
            traceId := traceId
            spanId := spanId
            name := name
            kind := kind
            seq := seq
            txid := otlpIntAttr? sp "pronto.txid"
            txid8 := otlpStrAttr? sp "pronto.txid8"
            drainName := otlpStrAttr? sp "pronto.drain.name"
            linkSpanIds := links
          } :: out
  pure out.reverse

private def parseWals (walText : String) : Except String (List WalTx) := do
  let lines := (walText.splitOn "\n").filter fun l => !l.trimAscii.toString.isEmpty
  let mut out : List WalTx := []
  for line in lines do
    let j ← Json.parse line
    let walSeq ← optEx "missing wal_seq" (jInt? j "wal_seq")
    let txid ← optEx "missing wal txid" (jInt? j "txid")
    let txid8 ← optEx "missing wal txid8" (jStr? j "txid8")
    let traceparent := (jStr? j "traceparent").getD ""
    let opsArr ← optEx "missing wal ops" (jArr? j "ops")
    let mut ops : List WalOp := []
    for o in opsArr do
      let table ← optEx "missing op.table" (jStr? o "table")
      let op ← optEx "missing op.op" (jStr? o "op")
      let pk ← optEx "missing op.pk" (jObjVal? o "pk")
      ops := { table := table, op := op, pk := pk, old? := jObjVal? o "old", new? := jObjVal? o "new" } :: ops
    out := { walSeq := walSeq, txid := txid, txid8 := txid8, traceparent := traceparent, ops := ops.reverse } :: out
  pure out.reverse

private def parseTxnTrace (text : String) : Except String (List TxnTraceRow) := do
  let j ← Json.parse text
  match j with
  | .arr xs =>
      let mut out : List TxnTraceRow := []
      for r in xs do
        let txid8 ← optEx "missing txn_trace.txid8" (jStr? r "txid8")
        let tp := (jStr? r "traceparent").getD ""
        out := { txid8 := txid8, traceparent := tp } :: out
      pure out.reverse
  | _ => throw "txn_trace.json must be array"

private partial def canonVal : Json → String
  | .str s => s
  | .num n => if n.exponent == 0 then toString n.mantissa else toString n
  | .bool b => if b then "true" else "false"
  | .null => ""
  | .arr xs => Json.compress (.arr (xs.map fun v => .str (canonVal v)))
  | other => Json.compress other

private def fieldCanon (j : Json) (k : String) : String :=
  match jObjVal? j k with
  | some v => canonVal v
  | none => ""

private partial def canonStateVal : Json → String
  | .str s => s!"val:{s}"
  | .num n => s!"val:{if n.exponent == 0 then toString n.mantissa else toString n}"
  | .bool b => if b then "val:true" else "val:false"
  | .null => "null"
  | .arr xs => s!"arr:{Json.compress (.arr (xs.map fun v => .str (canonStateVal v)))}"
  | other => s!"obj:{Json.compress other}"

private def fieldStateCanon (j : Json) (k : String) : String :=
  match jObjVal? j k with
  | some v => canonStateVal v
  | none => "missing"

-- Suite 1: Ledger & WAL completeness
private def checkSuite1 (spans txCommitSpans : List Span) (wals : List WalTx) (tt : List TxnTraceRow) (rep : DiffReport) : DiffReport := Id.run do
  let mut r := rep
  if spans.isEmpty then r := r.addReg "ledger_wal_completeness: empty OTLP spans"
  if wals.isEmpty then r := r.addReg "ledger_wal_completeness: empty WAL"
  if tt.isEmpty then r := r.addReg "ledger_wal_completeness: empty mecha.txn_trace"
  let seqOk := (List.range spans.length).zip spans |>.all fun (i, sp) => sp.seq == Int.ofNat (i + 1)
  if !seqOk then r := r.addReg "ledger_wal_completeness: pronto.seq is not strictly contiguous 1..N"
  if spans.any fun s => s.kind == "ledger.gap" then r := r.addReg "ledger_wal_completeness: unexpected ledger.gap"
  let walSeqOk := (List.range wals.length).zip wals |>.all fun (i, w) => w.walSeq == Int.ofNat (i + 1)
  if !walSeqOk then r := r.addReg "ledger_wal_completeness: wal_seq is not strictly contiguous"
  let missingTxid8 := txCommitSpans.filter fun s => s.txid8.isNone
  if !missingTxid8.isEmpty then
    r := r.addReg s!"ledger_wal_completeness: {missingTxid8.length} tx.commit span(s) missing pronto.txid8"
  let otlpTxid8s := txCommitSpans.filterMap (·.txid8)
  let walTxid8s := wals.map (·.txid8)
  if otlpTxid8s != walTxid8s then
    r := r.addReg s!"ledger_wal_completeness: OTLP tx.commit txid8 ({otlpTxid8s.length}) != WAL txid8 ({walTxid8s.length})"
  if mergeSortStrings (tt.map (·.txid8)) != mergeSortStrings walTxid8s then
    r := r.addReg "ledger_wal_completeness: mecha.txn_trace txid8 set disagrees with WAL"
  let tracePairs := mergeSortStrings (tt.map fun row => s!"{row.txid8}|{row.traceparent}") |>.toArray
  let traceMatchOk := wals.all fun w => bsearchStr tracePairs s!"{w.txid8}|{w.traceparent}"
  if !traceMatchOk then r := r.addReg "ledger_wal_completeness: mecha.txn_trace traceparent mismatch against WAL"
  let spanIdSorted := mergeSortStrings (spans.map (·.spanId)) |>.toArray
  let drainLinksOk := (spans.filter (·.kind == "drain.run")).all fun ds =>
    ds.linkSpanIds.all fun lid => bsearchStr spanIdSorted lid
  if !drainLinksOk then r := r.addReg "ledger_wal_completeness: drain.run links reference missing OTLP spans"
  if r.regressions.length == rep.regressions.length then
    r := r.addPass s!"ledger_wal_completeness (spans={spans.length}, commits={wals.length})"
  r

-- Suite 2: Multi-table atomic prefix & zero tearing (`Pronto.states`, `Pronto.fold`)
abbrev FieldMap := List (String × String)
abbrev RowMap := List (String × FieldMap)
abbrev RelState := List (String × RowMap)

private def sortPairs {α : Type} (xs : List (String × α)) : List (String × α) :=
  xs.toArray.qsort (fun a b => a.1 < b.1) |>.toList

private def setAssoc {α : Type} (xs : List (String × α)) (k : String) (v : α) : List (String × α) :=
  sortPairs ((k, v) :: xs.filter (·.1 != k))

private def delAssoc {α : Type} (xs : List (String × α)) (k : String) : List (String × α) :=
  xs.filter (·.1 != k)

private def getAssoc {α : Type} (xs : List (String × α)) (k : String) : Option α :=
  (xs.find? (·.1 == k)).map Prod.snd

private def parseStrList (j? : Option Json) : List String :=
  match j? with
  | some (.arr xs) => xs.toList.filterMap (·.getStr?.toOption)
  | _ => []

private def parseStrListMap (j? : Option Json) : List (String × List String) :=
  match j? with
  | some (.obj m) =>
      sortPairs (m.toList.map fun (k, v) => (k, parseStrList (some v)))
  | _ => []

private def parseRelState (j : Json) : Except String RelState := do
  match j with
  | .obj tMap =>
      let mut tables : RelState := []
      for (tName, tVal) in tMap.toList do
        match tVal with
        | .obj rMap =>
            let mut rows : RowMap := []
            for (pkKey, rVal) in rMap.toList do
              match rVal with
              | .obj fMap =>
                  let fields := sortPairs (fMap.toList.map fun (fn, fv) => (fn, canonStateVal fv))
                  rows := (pkKey, fields) :: rows
              | _ => throw s!"RelState row {tName}.{pkKey} must be JSON object"
            tables := (tName, sortPairs rows) :: tables
        | _ => throw s!"RelState table {tName} must be JSON object"
      pure (sortPairs tables)
  | _ => throw "RelState must be JSON object"

private def pkKeyFor (op : WalOp) (row? : Option Json) (pkCols : List String) : String :=
  let lookup (c : String) : String :=
    let fromPk := fieldCanon op.pk c
    if !fromPk.isEmpty then fromPk
    else match row? with | some r => fieldCanon r c | none => ""
  String.intercalate "|" (pkCols.map lookup)

private def extractFields (row : Json) (tracked : List String) : FieldMap :=
  sortPairs (tracked.map fun f => (f, fieldStateCanon row f))

private def mkWalApp
    (seedState : RelState)
    (tables : List String)
    (pkColsMap : List (String × List String))
    (trackedMap : List (String × List String))
    (viewerScopes : List String) : Pronto.App RelState WalTx where
  seed := seedState
  update := fun s w =>
    w.ops.foldl (fun acc op =>
      if !tables.contains op.table then acc
      else
        let pkCols := (getAssoc pkColsMap op.table).getD ["id"]
        let tracked := (getAssoc trackedMap op.table).getD []
        let rowMap := (getAssoc acc op.table).getD []
        if op.op == "INSERT" then
          match op.new? with
          | none => acc
          | some nr =>
              let scopeOk := viewerScopes.isEmpty || viewerScopes.contains (fieldCanon nr "scope_id")
              if scopeOk then
                let key := pkKeyFor op op.new? pkCols
                setAssoc acc op.table (setAssoc rowMap key (extractFields nr tracked))
              else acc
        else if op.op == "UPDATE" then
          let key := pkKeyFor op (op.new?.orElse fun _ => op.old?) pkCols
          match op.new? with
          | none => acc
          | some nr =>
              let scopeOk := viewerScopes.isEmpty || viewerScopes.contains (fieldCanon nr "scope_id")
              if scopeOk then
                setAssoc acc op.table (setAssoc rowMap key (extractFields nr tracked))
              else
                setAssoc acc op.table (delAssoc rowMap key)
        else if op.op == "DELETE" then
          let key := pkKeyFor op op.old? pkCols
          setAssoc acc op.table (delAssoc rowMap key)
        else acc) s

private def checkSuite2 (wals : List WalTx) (client : Json) (rep : DiffReport) : DiffReport := Id.run do
  let mut r := rep
  match jObjVal? client "atomic_prefix" with
  | none => return r.addReg "atomic_prefix_and_no_tearing: missing atomic_prefix section"
  | some ap =>
      let tables := parseStrList (jObjVal? ap "tables")
      let pkColsMap := parseStrListMap (jObjVal? ap "pk_columns")
      let trackedMap := parseStrListMap (jObjVal? ap "tracked_fields")
      let viewerScopes := parseStrList (jObjVal? ap "viewer_scopes")
      let startCount := (jNat? ap "start_wal_tx_count").getD 0
      let requireFinal := (jBool? ap "require_final_convergence").getD true
      if tables.isEmpty then
        return r.addReg "atomic_prefix_and_no_tearing: empty tracked tables"
      let baseState ← match jObjVal? ap "base_state" with
        | none => return r.addReg "atomic_prefix_and_no_tearing: missing base_state"
        | some bj => match parseRelState bj with
            | .ok st => pure st
            | .error e => return r.addReg s!"atomic_prefix_and_no_tearing: invalid base_state: {e}"
      let callbacks ← match jArr? ap "callbacks" with
        | none => return r.addReg "atomic_prefix_and_no_tearing: missing callbacks array"
        | some arr =>
            let mut out : List RelState := []
            for item in arr do
              match parseRelState item with
              | .ok st => out := st :: out
              | .error e => return r.addReg s!"atomic_prefix_and_no_tearing: invalid callback state: {e}"
            pure out.reverse
      let coldHydration ← match jObjVal? ap "cold_hydration" with
        | none => return r.addReg "atomic_prefix_and_no_tearing: missing cold_hydration"
        | some hj => match parseRelState hj with
            | .ok st => pure st
            | .error e => return r.addReg s!"atomic_prefix_and_no_tearing: invalid cold_hydration: {e}"

      let relevantWals := (wals.drop startCount).filter fun w => w.ops.any fun op => tables.contains op.table
      if relevantWals.isEmpty then
        return r.addReg "atomic_prefix_and_no_tearing: no WAL transactions observed for tracked tables"
      let app := mkWalApp baseState tables pkColsMap trackedMap viewerScopes
      let expectedStates := Pronto.states app relevantWals
      let finalState := Pronto.fold app relevantWals
      let validStates := (baseState :: expectedStates).toArray

      if callbacks.isEmpty then
        r := r.addReg "atomic_prefix_and_no_tearing: empty createMechaClient callbacks"
      else
        let mut prevIdx : Nat := 0
        for cb in callbacks do
          let mut foundIdx : Option Nat := none
          let mut i := prevIdx
          while i < validStates.size do
            if validStates[i]! == cb then
              foundIdx := some i
              break
            i := i + 1
          match foundIdx with
          | some idx => prevIdx := idx
          | none =>
              if (validStates.toList.contains cb) then
                r := r.addGap "atomic_prefix_and_no_tearing [Pronto.pronto_sound]: callback sequence moved backwards across WAL commits"
              else
                r := r.addGap "atomic_prefix_and_no_tearing [Pronto.pronto_sound / hview]: raw callback observed torn or non-prefix state"
              break
        if requireFinal && callbacks.getLast! != finalState then
          r := r.addGap "atomic_prefix_and_no_tearing: final callback state != Pronto.fold"

      if requireFinal then
        if coldHydration != finalState then
          r := r.addGap "atomic_prefix_and_no_tearing [Pronto.pronto_sound]: cold hydraClient preload != Pronto.fold"
      else
        if !(validStates.toList.contains coldHydration) then
          r := r.addGap "atomic_prefix_and_no_tearing [Pronto.pronto_sound]: cold hydraClient preload outside WAL prefix"

      if r.regressions.length == rep.regressions.length && r.gaps.length == rep.gaps.length then
        r := r.addPass s!"atomic_prefix_and_no_tearing (tables={tables.length}, wal_txs={relevantWals.length}, callbacks={callbacks.length})"
      r

-- Suite 3: Generic optimistic Tier soundness (`Pronto.Tier`, `tier_predicts`, `tier_quiet`)
structure GenericOptOp where
  id : String
  op : String
  deriving BEq, Repr

private def tierCountApp : Pronto.App Int GenericOptOp where
  seed := 0
  update := fun s e =>
    if e.op == "insert" then s + 1
    else if e.op == "delete" then s - 1
    else s

private def confirmedOpsFromWal
    (wals : List WalTx)
    (table subjectCol subjectId pkCol : String) : List GenericOptOp := Id.run do
  let mut live : List String := []
  let mut history : List GenericOptOp := []
  for w in wals do
    for op in w.ops do
      if op.table == table then
        let pk := pkKeyFor op (op.new?.orElse fun _ => op.old?) [pkCol]
        let owner := match op.new? with
          | some nr => fieldCanon nr subjectCol
          | none => match op.old? with | some orow => fieldCanon orow subjectCol | none => ""
        if op.op == "INSERT" && owner == subjectId && !pk.isEmpty then
          if !live.contains pk then
            live := pk :: live
            history := { id := pk, op := "insert" } :: history
        else if op.op == "DELETE" && !pk.isEmpty then
          if live.contains pk then
            live := live.filter (· != pk)
            history := { id := pk, op := "delete" } :: history
  history.reverse

private def parseOptOps (arr? : Option (Array Json)) : List GenericOptOp :=
  match arr? with
  | none => []
  | some xs => xs.toList.filterMap fun p => do
      let pid ← jStr? p "id"
      let op := (jStr? p "op").getD "insert"
      pure { id := pid, op := op }

private def checkSuite3 (wals : List WalTx) (client : Json) (rep : DiffReport) : DiffReport := Id.run do
  let mut r := rep
  match jObjVal? client "optimistic_tier" with
  | none => return r.addReg "optimistic_tier_soundness: missing optimistic_tier section"
  | some ot =>
      let table := (jStr? ot "table").getD ""
      let subjectCol := (jStr? ot "subject_column").getD ""
      let subjectId := (jStr? ot "subject_id").getD ""
      let pkCol := (jStr? ot "pk_column").getD "id"
      let forbiddenIds := parseStrList (jObjVal? ot "forbidden_wal_ids")
      if table.isEmpty || subjectCol.isEmpty || subjectId.isEmpty then
        return r.addReg "optimistic_tier_soundness: missing table/subject metadata"
      for fid in forbiddenIds do
        let committed := wals.any fun w => w.ops.any fun op =>
          op.table == table && pkKeyFor op op.new? [pkCol] == fid && op.op != "DELETE"
        if committed then
          r := r.addReg s!"optimistic_tier_soundness: forbidden/refused row {fid} committed to {table} WAL"
      match jArr? ot "snapshots" with
      | none => return r.addReg "optimistic_tier_soundness: missing snapshots"
      | some snaps =>
          if snaps.size < 3 then
            return r.addReg s!"optimistic_tier_soundness: expected >= 3 snapshots, got {snaps.size}"
          for sj in snaps do
            let walCount := (jNat? sj "wal_tx_count").getD 0
            let confirmed := confirmedOpsFromWal (wals.take walCount) table subjectCol subjectId pkCol
            let proposed := parseOptOps (jArr? sj "proposed")
            let refused := parseStrList (jObjVal? sj "refused")
            let obs := (jInt? sj "observed_count").getD (-999)
            let expectQuiet := (jBool? sj "expect_quiet").getD false
            let tier : Pronto.Tier GenericOptOp String := { confirmed := confirmed, proposed := proposed, refused := refused }
            let predicted := tier.state tierCountApp (·.id)
            if obs != predicted then
              r := r.addGap s!"optimistic_tier_soundness [Pronto.tier_predicts]: observed {obs} != WAL-derived Tier.state {predicted} at wal_tx_count={walCount}"
            if expectQuiet then
              let quietVal := Pronto.fold tierCountApp tier.confirmed
              if !(tier.pending (·.id)).isEmpty || obs != quietVal then
                r := r.addGap s!"optimistic_tier_soundness [Pronto.tier_quiet]: quiet snapshot {obs} != WAL fold {quietVal}"
          if r.regressions.length == rep.regressions.length && r.gaps.length == rep.gaps.length then
            r := r.addPass s!"optimistic_tier_soundness (table={table}, snapshots={snaps.size})"
          r

-- Suite 4: Subject-scoped RLS non-interference across clients & live callbacks
private def liveOwnedPksFromWal
    (wals : List WalTx)
    (table subjectCol pkCol : String) : List (String × String) := Id.run do
  let mut active : List (String × String) := [] -- (pk, owner)
  for w in wals do
    for op in w.ops do
      if op.table == table then
        let pk := pkKeyFor op (op.new?.orElse fun _ => op.old?) [pkCol]
        if op.op == "INSERT" || op.op == "UPDATE" then
          let owner := match op.new? with | some nr => fieldCanon nr subjectCol | none => ""
          if !pk.isEmpty && !owner.isEmpty then
            active := (pk, owner) :: active.filter (·.1 != pk)
        else if op.op == "DELETE" && !pk.isEmpty then
          active := active.filter (·.1 != pk)
  active

private def checkSuite4 (wals : List WalTx) (client : Json) (rep : DiffReport) : DiffReport := Id.run do
  let mut r := rep
  match jObjVal? client "rls" with
  | none => return r.addReg "subject_rls_non_interference: missing rls section"
  | some rj =>
      let tableEntries := (jArr? rj "tables").getD #[]
      if tableEntries.isEmpty then
        return r.addReg "subject_rls_non_interference: empty rls.tables"
      let mut totalSubjects : Nat := 0
      let mut totalRows : Nat := 0
      for te in tableEntries do
        let table := (jStr? te "table").getD ""
        let subjectCol := (jStr? te "subject_column").getD ""
        let pkCol := (jStr? te "pk_column").getD "id"
        if table.isEmpty || subjectCol.isEmpty then
          r := r.addReg "subject_rls_non_interference: invalid table descriptor"
        else
          let active := liveOwnedPksFromWal wals table subjectCol pkCol
          let subjects := (jArr? te "subjects").getD #[]
          if subjects.isEmpty then
            r := r.addReg s!"subject_rls_non_interference: no subjects recorded for {table}"
          let mut nonEmptySubjects : Nat := 0
          for se in subjects do
            totalSubjects := totalSubjects + 1
            let sid := (jStr? se "subject_id").getD ""
            let expectedPks := mergeSortStrings (active.filterMap fun (pk, o) => if o == sid then some pk else none)
            if !expectedPks.isEmpty then nonEmptySubjects := nonEmptySubjects + 1
            let obsRows : List (String × String) ← match jObjVal? se "observed_rows" with
              | some (.arr obsArr) =>
                  let mut parsedRows : List (String × String) := []
                  let mut malformed : Nat := 0
                  for row in obsArr do
                    match jStr? row "pk", jStr? row "owner" with
                    | some pk, some owner => parsedRows := (pk, owner) :: parsedRows
                    | _, _ => malformed := malformed + 1
                  if malformed > 0 then
                    r := r.addReg s!"subject_rls_non_interference: {table} subject {sid} had {malformed} malformed observed_rows entry(s)"
                  pure parsedRows.reverse
              | some _ =>
                  r := r.addReg s!"subject_rls_non_interference: {table} subject {sid} observed_rows is not an array"
                  pure []
              | none =>
                  r := r.addReg s!"subject_rls_non_interference: {table} subject {sid} missing observed_rows"
                  pure []
            totalRows := totalRows + obsRows.length
            if !obsRows.all (fun (_, o) => o == sid) then
              r := r.addGap s!"subject_rls_non_interference [Pronto.origin_is_writer]: cross-subject leakage into {sid} on {table}"
            let obsPks := mergeSortStrings (obsRows.map Prod.fst)
            if obsPks != expectedPks then
              r := r.addReg s!"subject_rls_non_interference: {table} subject {sid} observed {obsPks.length} != WAL {expectedPks.length}"
          if nonEmptySubjects == 0 then
            r := r.addReg s!"subject_rls_non_interference: no non-empty WAL subjects on {table}"

      match jArr? rj "live_visibility_snapshots" with
      | none => r := r.addReg "subject_rls_non_interference: missing live_visibility_snapshots"
      | some snaps =>
          for sj in snaps do
            let viewer := (jStr? sj "viewer_id").getD ""
            let owner := (jStr? sj "row_owner").getD ""
            if viewer.isEmpty || viewer != owner then
              r := r.addGap s!"subject_rls_non_interference [Pronto.origin_is_writer]: live snapshot viewer={viewer} leaked row_owner={owner}"

      let refusals := (jArr? rj "cross_write_refusals").getD #[]
      if refusals.isEmpty then
        r := r.addReg "subject_rls_non_interference: missing cross_write_refusals"
      else
        for ref in refusals do
          let lbl := (jStr? ref "label").getD "unknown"
          if !(jBool? ref "refused").getD false then
            r := r.addReg s!"subject_rls_non_interference: cross-subject write {lbl} was not refused"

      if r.regressions.length == rep.regressions.length && r.gaps.length == rep.gaps.length then
        r := r.addPass s!"subject_rls_non_interference (tables={tableEntries.size}, subjects={totalSubjects}, rows={totalRows})"
      r

-- Suite 5: Lossless causal shape delivery (`Pronto.recompute`, `Pronto.incShown`), drain span links, & cache invalidation
private def streamCountApp : Pronto.App Int String where
  seed := 0
  update := fun s opName =>
    if opName == "insert" then s + 1
    else if opName == "delete" then s - 1
    else s

private def walStreamEvents
    (wals : List WalTx)
    (table filterCol filterVal pkCol : String) : List (Int × String × String) := Id.run do
  let rowMatches (row? : Option Json) : Bool :=
    filterCol.isEmpty || (match row? with | some row => fieldCanon row filterCol == filterVal | none => false)
  let mut evs : List (Int × String × String) := []
  for w in wals do
    for op in w.ops do
      if op.table == table then
        if op.op == "INSERT" then
          if rowMatches op.new? then
            evs := (w.txid, "insert", pkKeyFor op op.new? [pkCol]) :: evs
        else if op.op == "DELETE" then
          if rowMatches op.old? then
            evs := (w.txid, "delete", pkKeyFor op op.old? [pkCol]) :: evs
        else if op.op == "UPDATE" then
          let shapeOp? :=
            if filterCol.isEmpty then some "update"
            else match rowMatches op.old?, rowMatches op.new? with
              | true, true => some "update"
              | false, true => some "insert"
              | true, false => some "delete"
              | false, false => none
          if let some shapeOp := shapeOp? then
            let pk := pkKeyFor op (op.new?.orElse fun _ => op.old?) [pkCol]
            evs := (w.txid, shapeOp, pk) :: evs
  evs.reverse

private def readDeliveries (rows : Array Json) : Except String (List (Int × String × String)) :=
  rows.toList.mapM fun d => do
    let txid ← optEx "delivery missing txid" (jInt? d "txid")
    let op ← optEx "delivery missing op" (jStr? d "op")
    let pk ← optEx "delivery missing pk" (jStr? d "pk")
    pure (txid, op, pk)

private def compareStream (expected : List (Int × String × String)) (rows : Array Json) : Except String Unit := do
  let observed ← readDeliveries rows
  if observed != expected then
    throw s!"shape stream differs from committed changes: expected {repr expected}, observed {repr observed}"

private def checkSuite5 (spans txCommitSpans : List Span) (wals : List WalTx) (client : Json) (rep : DiffReport) : DiffReport := Id.run do
  let mut r := rep
  let drainRunSpans := spans.filter (·.kind == "drain.run")
  match jObjVal? client "stream_and_drains" with
  | none => return r.addReg "lossless_stream_and_drain_causality: missing stream_and_drains section"
  | some sd =>
      let readbacks := (jArr? sd "stream_readbacks").getD #[]
      if readbacks.isEmpty then
        r := r.addReg "lossless_stream_and_drain_causality: empty stream_readbacks"
      let mut totalEvents : Nat := 0
      for rb in readbacks do
        let table := (jStr? rb "table").getD ""
        let filterCol := (jStr? rb "filter_column").getD ""
        let filterVal := (jStr? rb "filter_value").getD ""
        let pkCol := (jStr? rb "pk_column").getD "id"
        let requireZero := (jBool? rb "require_zero_drop").getD false
        let walSeq := walStreamEvents wals table filterCol filterVal pkCol
        totalEvents := totalEvents + walSeq.length
        if walSeq.length < 2 then
          r := r.addReg s!"lossless_stream_and_drain_causality: expected >= 2 stream events on {table}, got {walSeq.length}"
        let opsOnly := walSeq.map fun (_, opName, _) => opName
        let mut zeroDrops := 0
        for i in List.range opsOnly.length do
          let recI := Pronto.recompute streamCountApp (fun _ _ v => if v == 0 then [0] else []) opsOnly i
          let incI := Pronto.incShown streamCountApp id (fun v => if v == 0 then [0] else []) opsOnly i
          if recI != incI then
            r := r.addGap s!"lossless_stream_and_drain_causality: recompute != incShown at {i} on {table}"
          if !recI.isEmpty then zeroDrops := zeroDrops + 1
        if requireZero && zeroDrops == 0 then
          r := r.addReg s!"lossless_stream_and_drain_causality: expected transient drop to 0 on {table}"
        match jArr? rb "deliveries" with
        | none => r := r.addReg s!"lossless_stream_and_drain_causality: missing deliveries for {table}"
        | some delivs =>
            if let .error reason := compareStream walSeq delivs then
              r := r.addGap s!"lossless_stream_and_drain_causality [Pronto.traced]: {table}: {reason}"

      let drains := (jArr? sd "drains").getD #[]
      for dr in drains do
        let dName := (jStr? dr "drain_name").getD ""
        let srcTable := (jStr? dr "source_table").getD ""
        let srcWals := wals.filter fun w => w.ops.any fun op => op.table == srcTable
        if srcWals.isEmpty then
          r := r.addReg s!"lossless_stream_and_drain_causality: no WAL writes on drain source_table={srcTable}"
        let triggerOk := srcWals.all fun sw =>
          match txCommitSpans.find? fun s => s.txid == some sw.txid with
          | none => false
          | some cs => drainRunSpans.any fun ds =>
              ds.drainName == some dName && ds.linkSpanIds.contains cs.spanId
        if !triggerOk then
          r := r.addReg s!"lossless_stream_and_drain_causality: drain.run {dName} missing triggers link to {srcTable} tx.commit"

      let cacheInvalidated := (jNat? sd "cache_invalidated_reads").getD 0
      let minCacheInvalidated := (jNat? sd "min_cache_invalidated_reads").getD 1
      if minCacheInvalidated < 1 || cacheInvalidated < minCacheInvalidated then
        r := r.addGap s!"lossless_stream_and_drain_causality: cache_invalidated_reads={cacheInvalidated} < required {minCacheInvalidated}"

      if r.regressions.length == rep.regressions.length && r.gaps.length == rep.gaps.length then
        r := r.addPass s!"lossless_stream_and_drain_causality (readbacks={readbacks.size}, events={totalEvents}, drains={drains.size})"
      r

-- Suite 6: Compound simultaneous faults, edgeClock timers, & multi-client convergence (`Pronto.pronto_sound`)
private def checkSuite6 (client : Json) (rep : DiffReport) : DiffReport := Id.run do
  let mut r := rep
  match jObjVal? client "faults_and_timers" with
  | none => return r.addGap "compound_fault_and_timer_resilience [Pronto.pronto_sound]: missing faults_and_timers section"
  | some ft =>
      let live503 := (jNat? ft "live_503_count").getD 0
      let reset409 := (jNat? ft "reset_409_count").getD 0
      let offlineReplays := (jNat? ft "offline_replays").getD 0
      let overlap := (jBool? ft "compound_overlap_exercised").getD false
      if live503 < 1 || reset409 < 1 || offlineReplays < 1 || !overlap then
        r := r.addGap s!"compound_fault_and_timer_resilience [Pronto.pronto_sound]: incomplete compound faults (503={live503}, 409={reset409}, offline={offlineReplays}, overlap={overlap})"
      if !(jBool? ft "all_clients_converged").getD false then
        r := r.addGap "compound_fault_and_timer_resilience [Pronto.pronto_sound]: clients failed final convergence with Postgres"
      if !(jBool? ft "cold_hydration_converged").getD false then
        r := r.addGap "compound_fault_and_timer_resilience [Pronto.pronto_sound]: cold hydraClient preload diverged"
      let timers ← match jObjVal? ft "timers" with
        | none =>
            r := r.addReg "compound_fault_and_timer_resilience: missing timers evidence"
            pure #[]
        | some (.arr xs) =>
            if xs.isEmpty then
              r := r.addReg "compound_fault_and_timer_resilience: empty timers evidence"
            pure xs
        | some _ =>
            r := r.addReg "compound_fault_and_timer_resilience: timers evidence must be an array"
            pure #[]
      for t in timers do
        let lbl := (jStr? t "label").getD "timer"
        let before := (jInt? t "before").getD (-1)
        let after := (jInt? t "after").getD (-1)
        let retick := (jInt? t "retick_after").getD (-1)
        let delta := (jInt? t "expected_delta").getD 1
        if before < 0 || after != before + delta then
          r := r.addGap s!"compound_fault_and_timer_resilience [Pronto.pronto_sound]: timer {lbl} transition {before} -> {after} != +{delta}"
        if retick != after then
          r := r.addGap s!"compound_fault_and_timer_resilience [Pronto.pronto_sound]: duplicate timer retick mutated {lbl} {after} -> {retick}"
      if r.regressions.length == rep.regressions.length && r.gaps.length == rep.gaps.length then
        r := r.addPass s!"compound_fault_and_timer_resilience (503={live503}, 409={reset409}, offline={offlineReplays}, timers={timers.size})"
      r

private def runChecks (otlpPath walPath ttPath clientPath : String) : IO UInt32 := do
  let otlpText ← IO.FS.readFile otlpPath
  let walText ← IO.FS.readFile walPath
  let ttText ← IO.FS.readFile ttPath
  let clientText ← IO.FS.readFile clientPath
  let spans ← IO.ofExcept (parseSpans otlpText)
  let wals ← IO.ofExcept (parseWals walText)
  let tt ← IO.ofExcept (parseTxnTrace ttText)
  let client ← IO.ofExcept (Json.parse clientText)
  let txCommitSpans := spans.filter fun s => s.kind == "tx.commit"
  let rep : DiffReport := {}
  let rep := checkSuite1 spans txCommitSpans wals tt rep
  let rep := checkSuite2 wals client rep
  let rep := checkSuite3 wals client rep
  let rep := checkSuite4 wals client rep
  let rep := checkSuite5 spans txCommitSpans wals client rep
  let rep := checkSuite6 client rep
  for p in rep.passes do IO.println s!"SUITE_PASS {p}"
  for g in rep.gaps do IO.eprintln s!"THEOREM_VIOLATION {g}"
  for reg in rep.regressions do IO.eprintln s!"REGRESSION {reg}"
  if rep.regressions.isEmpty && rep.gaps.isEmpty && rep.passes.length == 6 then
    IO.println s!"STRICT_DIFF_PASSED suites={rep.passes.length} violations=0"
    pure 0
  else
    IO.eprintln s!"STRICT_DIFF_FAILED violations={rep.gaps.length + rep.regressions.length} passes={rep.passes.length}/6"
    pure 1

#print axioms Pronto.pronto_sound

def main (args : List String) : IO UInt32 := do
  match args with
  | ["--stream", path] => do
      let evidence ← IO.ofExcept (Json.parse (← IO.FS.readFile path))
      if let some fold := jObjVal? evidence "countFold" then
        let history : CountFold.History ← IO.ofExcept (Lean.fromJson? fold)
        unless CountFold.agrees history do throw (IO.userError "count fold disagrees with logical intents")
      let commits ← IO.ofExcept (optEx "missing commits" (jArr? evidence "commits"))
      let deliveries ← IO.ofExcept (optEx "missing deliveries" (jArr? evidence "deliveries"))
      let expected ← IO.ofExcept (readDeliveries commits)
      if expected.isEmpty then throw (IO.userError "empty committed stream")
      IO.ofExcept (compareStream expected deliveries)
      IO.println s!"STREAM_PASS committed={expected.length}"
      pure 0
  | [otlpPath, walPath, ttPath, clientPath] =>
      runChecks otlpPath walPath ttPath clientPath
  | _ =>
      IO.eprintln "usage: ProntoLedgerVerifier.lean <otlp.jsonl> <wal.ndjson> <txn_trace.json> <client_ledger.json> | --stream <stream.json>"
      pure 2
