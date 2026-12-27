# MRL Kernel Core

This document defines the executable kernel boundary for the MRL formalization
track. It is intentionally smaller than Lean4. Its completion target is a
trusted MAO domain language that can prove business closure, complete
responsibility, controlled execution and failure recovery before a rule is
admitted to production policy evaluation.

The Bun implementation is `backend/mrl/kernel.ts` and the CLI entry is
`mrl kernel FILE... --json`.

## Supported declarations

- `module Name`
- `import Name`
- persistent directory resolution by module name with dependency ordering and
  cycle detection (`--root DIR` on the CLI)
- `inductive Name where` followed by constructor rows
- typed `def` declarations
- `theorem` declarations with `by rfl` proof checking
- closed boolean propositions reserved for `by decide`

Definitions are normalized by unfolding checked definitions. Recursive
definitions must expose a structural `match` over their first parameter. A
definition that cannot satisfy this boundary is rejected with
`MRL-KERNEL-TERMINATION`.

Definition bodies now use restricted type inference for variables, literals,
constructors, applications, and match branches. Callable definitions and
constructors expose their parameter signatures, so applying a value as a
function or passing a mismatched argument is rejected with a kernel type or
application diagnostic.

Theorem propositions use the same restricted inference for equality sides and
closed `by decide` booleans. `rfl` is admitted only after both equality sides
have the same inferred type and normalize definitionally equal.

## Current boundary

This core does not claim Lean4 compatibility and does not make full Lean4 a
release criterion. Persistent module resolution, dependent typing, explicit
proof terms, inductive elimination, implicit argument/type-class resolution and
indexed-family checking are bounded vertical slices that support the MAO
domain. The production criterion is semantic completeness over the controlled
system rather than general theorem-proving coverage.

### MAO business-semantic completeness

An MRL domain package is complete only when the kernel can check and replay all
of the following obligations for its declared scope.

1. Every Machine lifecycle state has a permitted transition, a finite terminal
   path and a lifecycle owner. A terminal state closes the current
   responsibility case. If the concrete lifecycle permits restart or
   reconfiguration, that reset edge remains in the proof and starts a new
   epoch or generation with an accountable owner.
2. Every Operator, Foreman and script action has one responsible identity. A
   script/Agent handoff records the author, the boundary and the next owner.
3. Every MCP, CLI and CrossDesk route has a checked surface, Machine scope,
   revision and authority epoch. Unlisted routes fail closed.
4. Every write has a lease, generation, receipt and terminal outcome. Unknown
   effects enter reconciliation and cannot be replayed under a new request ID.
5. Every failure and departure edge names a responsible repair owner and a
   finite recovery rule. No state may remain without an assigned next action.
6. Node revocation, heartbeat loss and reconnect invalidate old desktop,
   capability and lease credentials and produce replayable audit events.
7. The checked result includes a deterministic proof receipt containing the
   normalized inputs, rule revision, diagnostics, owner, next action and
   evidence references. The production `mao.mrl.responsibility-closure/1`
   receipt records these as `normalizedInputs`, `ruleRevision`, `diagnostics`,
   `nextActions` and `evidenceRefs`, alongside the graph digest and closure
   outcome.

The acceptance baseline for these obligations is the combined MRL lifecycle
and responsibility tests (`backend/mrl/machine-v2-design.test.ts`,
`backend/tests/machine-lifecycle-contract.test.ts`), durable capability and
reconciliation tests (`backend/tests/mcp2cli-ledger.test.ts`,
`backend/tests/cluster-capability-relay.test.ts`), desktop fencing tests
(`backend/tests/desktop-sharing.test.ts`) and real Bun process cluster tests
(`backend/tests/cluster-network-server.test.ts`). A future language feature is
valuable only when it strengthens one of these obligations or its proof
receipt.

The non-goals for this release are arbitrary metaprogramming and tactic
ecosystems, a complete type-class implementation, general-purpose compilation,
full mathematical library compatibility, open-ended effects and Lean4 source
compatibility. The existing rule MRL runtime remains the production path while
these domain obligations are checked against the MAO policy corpus.

## Stage 3 dependent-type vertical slice

`backend/mrl/dependent.ts` provides an isolated executable dependent lambda
calculus slice. It supports finite numeric universe levels (`Type0`, `Type1`,
and higher `TypeN` names), dependent `Pi` types whose level is the maximum of
their domain and body levels, annotated `fun` terms, applications, type
inference, beta normalization and capture-avoiding substitution. Universe
levels must be non-negative safe integers. The exported `DependentKernel` is
intentionally small and deterministic. It does not claim complete Lean4
universe constraints, elaboration, inductive elimination, tactics or proof
automation.

Definitional equality is alpha-aware for `Pi` and `fun` binders. Bound source
names may differ without changing a term, while free names remain nominal.

## Stage 3 first-class dependent modules

`backend/mrl/dependent-module.ts` adds a checked declaration surface on top of
the dependent kernel. `parseDependentModule` accepts one `module` declaration,
optional imports, typed `def` declarations, and explicit proof-term
`theorem` declarations. `DependentModuleKernel` admits each module atomically,
checks declaration types and bodies, and rejects duplicate modules or names.
Imports must already be admitted, so a failed declaration cannot partially
extend the global environment. `resolveDependentModules` loads a bounded
module graph below one resolver root, returns dependencies before dependants,
and rejects missing, cyclic, duplicate, or outside-root modules. This surface
is a checked module path for the current dependent slice. It does not claim
Lean4-compatible syntax, elaboration, tactics, termination inference, or
soundness/completeness proofs.

## Stage 4 proof-term elaborator vertical slice

`backend/mrl/proof-terms.ts` checks an explicit proof-term AST against the
Stage 3 kernel. It supports proof variables, lambda and application terms,
definitionally checked `rfl`, and a restricted `Eq.rec` transport term. `Eq.rec`
checks that the equality endpoints inhabit the carrier and that its motive is a
Sort-valued family over that carrier. The
`ProofElaborator` and `elaborateTheorem` APIs return a checked theorem record
or a stable `MRL-PROOF-*` diagnostic. This is an executable proof-term slice,
not a complete elaborator, tactic framework, inductive theorem prover or claim
of Lean4 compatibility.

The main kernel exposes `MrlKernel.checkDependentTheorem` as an explicit,
opt-in bridge to this proof-term checker. The bridge accepts the dependent AST
directly and returns the elaborated proof record. It does not translate legacy
`KernelModule` terms, merge the two environments, or imply that theorem
admission through the legacy `by rfl` surface has become dependent elaboration.
`MrlKernel.checkDependentTheoremSource` adds a deliberately small text surface
for `rfl`, proof variables, lambda terms and applications. Its syntax is only a
bridge convenience and is not the legacy MRL parser or a complete Lean parser.

## Stage 5 inductive data and eliminator vertical slice

`backend/mrl/inductive.ts` adds finite inductive declarations, constructor
checking, exact constructor coverage and a restricted eliminator/proof-term
surface. The built-in `Nat` and `Bool` declarations cover recursive and
nullary constructors. `InductiveKernel.eliminate` checks all branches before
normalizing a constructor case. An induction branch may additionally name
one hypothesis for each direct recursive constructor field through
`inductionBinders`. The non-recursive branch establishes the non-dependent
result type, and constructor-valued induction recursively normalizes each
direct recursive field before substituting its hypothesis.

Field declarations are checked as universe-valued dependent terms. Unknown
type references, malformed terms and values that are not types fail with
`MRL-IND-FIELD`. `match` and `induction` adapt their constructor rows to the
Stage 7 bounded pattern checker, including optional `subpatterns` for nested
constructor coverage.

This remains a bounded first-order slice. Dependent motives, nested recursive
elimination, termination proofs, and Lean4's full recursor generation remain
future work. Declaration admission now includes the bounded positivity check
described in Stage 9 below.

## Stage 6 universe arithmetic slice

`backend/mrl/universe.ts` provides explicit universe expressions with zero,
successor, named parameters and finite `max` forms. It normalizes nested maxima,
resolves a supplied parameter context, renders stable text, and checks the
cumulative `level <= level` relation. This gives later elaboration a checked
universe constraint representation. It is an arithmetic and ordering slice,
not a complete Lean4 universe-polymorphic elaborator or a soundness proof for
the whole MRL language.

## Stage 6 implicit arguments and type-class resolution

`backend/mrl/implicit.ts` adds a checked declaration environment with ordinary
implicit parameters and instance parameters. Explicit arguments constrain
omitted parameters through first-order unification, and an expected result type
may provide the remaining constraint. Type-class instances are selected by
class, target type, and deterministic priority. Missing and equal-priority
ambiguous candidates report `MRL-ELAB-MISSING-INSTANCE` and
`MRL-ELAB-AMBIGUOUS-INSTANCE`.

The slice intentionally excludes full Lean elaboration. It has no higher-order
unification, coercion search, local instance scopes, out-parameters, tactic
framework, or proof-producing soundness theorem.

## Stage 7 bounded pattern coverage

`backend/mrl/pattern-coverage.ts` checks finite constructor coverage, nested
constructor patterns, redundant branches, and constructor arity. Recursive
patterns are bounded by a configured depth. The checker reports stable
`MRL-COVERAGE-*` diagnostics and does not claim Lean4's complete pattern
compiler, inaccessible-pattern analysis, or coverage completeness theorem.

## Stage 8 direct recursive induction hypotheses

The Stage 8 extension above exposes direct recursive field results as named
induction hypotheses during `induction` branch checking. The non-recursive
branch supplies a single non-dependent result type, which is then checked for
each recursive branch. This is an executable responsibility boundary for
simple structural induction and does not claim complete Lean4 recursor or
termination support.

An `induction` term may also provide an explicit `motive` lambda. The bounded
checker requires a function from the eliminated inductive to a universe-valued
result and checks each constructor branch against that motive instantiated at
the constructor pattern. Direct recursive fields receive an induction
hypothesis at the same instantiated motive. This remains a small dependent
elimination slice. It does not infer motives, generate general recursors, or
provide Lean4 dependent eliminator semantics.

The current declaration surface also accepts a finite indexed-family slice.
`parameters` describe uniform family arguments and `indices` describe the
varying result arguments. Each indexed constructor must provide a `result`
family application, and constructor terms must provide checked `typeArgs` in
parameter/index order. Field types and result indices are substituted before
checking constructor arguments and branch binders. The implementation checks
family arity and dependent type equality, but it does not infer omitted
indices, compile equality constraints, or support general dependent pattern
elaboration.

`InductiveKernel.addMutual` registers a mutually recursive group atomically.
Constructor field types may refer to any declaration in the same group, and
cross-group constructor applications are type checked after registration. This
stage closes declaration, constructor typing, and the bounded positivity
boundary. It does not generate mutual recursors, infer recursive induction
hypotheses for other group members, or provide Lean4's complete positivity and
termination checker.

## Stage 9 bounded strict positivity

`InductiveKernel` rejects a declaration group when a member of that group has
negative polarity after traversing constructor-field `Pi` or lambda domains.
Each domain crossing flips polarity, while codomains and application arguments
retain it. Bound variables are tracked so a shadowing parameter is not mistaken
for a recursive name. The check is performed before the group is committed, so
a failed positivity check cannot leave a partially registered declaration.

This is a structural first-order boundary for the current `DTerm` AST. It does
not unfold aliases, reason about arbitrary type constructors, or prove Lean4's
full strict-positivity theorem. Nested positive occurrences are admitted for
declaration typing, while the existing induction surface still exposes only
direct recursive fields.

## Stage 9 parser soundness hardening

All dependent-kernel, proof-term, legacy-kernel, universe and rule tokenizers now use
cursor-based scanning. Unknown characters are rejected with a stable MRL syntax
diagnostic, and the legacy term parser rejects trailing tokens instead of
silently discarding them. The expression lexer accepts only ASCII space, tab,
carriage return and line feed as source whitespace. This closes a parser
soundness gap where malformed source could previously be truncated before
checking. Rule source uses the same ASCII whitespace boundary and rejects
unrecognized punctuation before parsing. It does not expand the supported
language syntax.

## Stage 10 bounded proof tactics

`backend/mrl/tactics.ts` provides a checked tactic front-end for the dependent
proof kernel. It accepts only `rfl`, `assumption`, `exact TERM`, bounded
`apply NAME; ...`, `constructor; LEFT; RIGHT` for the built-in `And`, and
`intro NAME; ...` sequences. `apply` consumes exactly
one Pi premise so its continuation remains a single deterministic subgoal.
Each generated proof term is immediately passed to
the existing proof-term checker, so tactic execution cannot bypass dependent
typing or definitional equality. Dependent module theorem declarations may use
these tactics after `by`, and module admission remains atomic on failure.

This is a deterministic tactic slice. It does not claim Lean4 tactic syntax,
automation, search, rewriting, induction tactics, or completeness of proof
search.

## Stage 11 closed-loop transition closure

`proveClosedLoop` optionally accepts a `transitionRelation` and checks the
declared lifecycle graph in addition to owner and decision rows. The proof
requires explicit source, target and deadline columns, at least one declared
terminal target, positive finite deadlines for non-terminal transitions, no
target without an outgoing declaration, and a path from every declared source
to a terminal target. Scoped graphs can include columns such as lifecycle mode
or tenant in `transitionScopeColumns`. A cycle that cannot reach a terminal is
reported as `MRL-PROOF-TRANSITION-CYCLE`, while a missing outgoing edge is
`MRL-PROOF-TRANSITION-DEADEND`.

This closes a concrete MAO responsibility gap. A policy can no longer prove a
current owner and next action while its lifecycle table contains an orphaned
state or an infinite non-terminal loop. The check is a bounded graph proof over
the evaluated finite relation. It does not claim general temporal logic,
infinite-state model checking, or Lean4 compatibility.

## Stage 12 responsibility closure

`proveResponsibilityClosure` checks the MAO responsibility state machine
directly. Every non-terminal state must declare a current owner and a backup
owner. Every handoff names a declared target state and may name the receiving
principal. Required `failure`, `timeout` and `unknown_effect` events can be
required for every non-terminal state. The checker rejects dead ends, cycles
that cannot reach a terminal state, invalid deadlines and ownerless handoff
targets.

The same proof accepts `lease`, `generation` and `token` invalidation records.
Each record must name at least one forbidden operation, which makes the write
fence explicit in the proof receipt. This is the MRL business-semantic closure
boundary. It proves MAO responsibility and recovery properties without making
MRL a general Lean4 language. Lean4 remains an optional external verifier for
the kernel implementation or selected theorems.

### Production admission adapter

Production Machine lifecycle boundaries call `backend/src/mrl-responsibility-runtime.ts#assertMachineResponsibilityClosure` before accepting a lifecycle snapshot or transition. The adapter converts the snapshot to a finite responsibility graph, runs `proveResponsibilityClosure`, and fails closed with `MACHINE_RESPONSIBILITY_CLOSURE_FAILED` when an obligation is missing. Invalid input is reported as `MACHINE_RESPONSIBILITY_CLOSURE_INVALID`. A deterministic `mao.mrl.responsibility-closure/1` receipt is appended to lifecycle evidence, while failed `MRL-PROOF-*` obligations are also returned for audit. Script frames are evaluated by the compiled responsibility policy, so an unavailable or unknown script effect is assigned to the business Foreman. Generation invalidation adds a dispatch fence for the previous generation. A principal may also carry scoped `context` and selected `dispatch` fields, which are retained in the receipt and included in owner and handoff identity checks.

The production adapter does not synthesize a backup principal. `backup` must be a Foreman principal supplied by the Machine state. Missing or non-Foreman values fail with `MACHINE_RESPONSIBILITY_BACKUP_REQUIRED` or `MACHINE_RESPONSIBILITY_BACKUP_INVALID`, and include `machine.responsibility.assign_backup` as the corrective action.

The lifecycle graph is proved per configuration or runtime generation. A
published, stopped, failed, removed or reconfigure-required record closes that
generation. A later restart or reconfiguration creates a new epoch and is
proved as a new graph, so deliberate operational restart loops do not become
unbounded responsibility paths.
