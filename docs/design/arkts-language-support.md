# Scope: ArkTS (.ets) language support — development reference

Status: **IMPLEMENTED** on `feat/arkts-language-support` (commit
`feat(extraction): add ArkTS (.ets) language support (#396)`). Closes #396.
Authored 2026-06-25.

This is the write-up of *how* ArkTS was added and *why* each decision was made,
so the next person extending ArkTS — or adding a similar TypeScript-derived
language — can repeat the wins and skip the dead ends. Read it alongside
`.claude/skills/add-lang/SKILL.md` (the generic checklist); this doc is the
ArkTS-specific layer.

## What ArkTS is

ArkTS (`.ets`) is the language of OpenHarmony / HarmonyOS apps. It is a
**superset of TypeScript** plus a declarative ArkUI layer:

```ets
@Entry
@Component
struct Index {                 // <-- `struct`, not `class`
  @State message: string = 'Hello';

  aboutToAppear(): void { this.loadData(); }   // lifecycle callback
  loadData(): void { new TaskService().fetch(); }

  build() {                    // <-- the UI tree
    Column() {                 // container component (has children block)
      Text(this.message)       // leaf component
      Card({ label: 'x' })     // custom component, leaf form
      Card({ label: 'y' }) {   // custom component, block form
        Text('child')
      }
    }
  }
}
```

The TypeScript bits (classes, interfaces, enums, type aliases, methods, imports,
calls) are byte-identical to TS. The ArkTS-only bits are `struct` declarations
and the ArkUI component-call syntax inside `build()`.

## Decision 1 — dedicated grammar, not the TS grammar

ArkTS *looks* like TypeScript, so the tempting shortcut is mapping `.ets` to the
existing `typescript` grammar. **Don't.** `struct Index {…}` and the ArkUI
component calls are not valid TypeScript — `tree-sitter-typescript` emits `ERROR`
nodes for `struct`, which swallows the entire component body (the most valuable
part of an `.ets` file). A dedicated grammar is required.

We vendor **`tree-sitter-arkts@0.1.0`** (npm; repo
`harmony-contrib/tree-sitter-arkts`, maintained by richerfu + Amaan Qureshi).
Key facts that made it the right pick:

- **ABI 14** — healthy under web-tree-sitter 0.25 (no shared-heap corruption; cf.
  the Lua/C# ABI-13 problems documented in `grammars.ts`).
- Built on `tree-sitter-javascript` 0.23.1, so node types match the TS grammar
  almost exactly — which is what lets the extractor reuse the TS config.
- Ships a **prebuilt `tree-sitter-arkts.wasm`** in the npm tarball, so no
  emscripten/Docker build was needed. We copied it straight into
  `src/extraction/wasm/tree-sitter-arkts.wasm` (~2 MB).

Health-check before trusting any grammar:
`node scripts/add-lang/check-grammar.mjs <wasm> sample.ets`.

## Decision 2 — reuse the TypeScript extractor

Because the grammar is a TS superset, `src/extraction/languages/arkts.ts` is tiny
— it spreads `typescriptExtractor` and overrides only two fields:

```ts
export const arktsExtractor: LanguageExtractor = {
  ...typescriptExtractor,
  functionTypes: ['function_declaration', 'arrow_function', 'function_expression', 'function_signature'],
  structTypes: ['struct_declaration'],
};
```

Everything else (`getSignature`, `getVisibility`, `isExported`, `extractImport`,
`classifyMethodNode`, `resolveBody`, …) is inherited verbatim. If you extend
ArkTS, prefer adding to this object over forking the TS logic.

## AST quirks you must know

Discovered with `node scripts/add-lang/dump-ast.mjs src/extraction/wasm/tree-sitter-arkts.wasm sample.ets`.
These are the non-obvious shapes:

1. **`struct_declaration`** — ArkUI components. Has `decorator:` fields,
   `name: type_identifier`, and `body: struct_body`. Maps cleanly to
   `structTypes` → `extractStruct` (which uses `bodyField: 'body'`, inherited from
   TS). Members (`build`, lifecycle callbacks, `@State` fields) extract as
   contained methods/properties automatically because `isInsideClassLikeNode()`
   already treats `struct` as class-like.

2. **Top-level functions parse oddly:**
   - `function foo(): T { … }` → a **named `function_expression`** (body
     attached). TS config already lists `function_expression`, so this works.
   - `export function foo(): T { … }` → a **`function_signature`** (name, params,
     return type, **no body**) followed by a *detached* sibling `statement_block`
     holding the body. We add `function_signature` to `functionTypes` so the
     symbol is still extracted. **Known limitation:** because the body is
     detached, calls *inside* an exported free function are not attributed to it.
     Calls inside struct methods and non-exported functions are fine.

3. **ArkUI component calls come in two shapes:**
   - Leaf form `Card({ … })` (no trailing block) → a plain **`call_expression`**
     with `function: identifier "Card"`.
   - Block form `Card({ … }) { … }` (with children) → a dedicated
     **`arkui_component_expression`** node (`function:` field + `children:
     arkui_children`). Built-in containers (`Column`, `Row`, `Flex`, …) always
     take this form.

## Component composition — how it links end-to-end

The goal: `codegraph_explore` should trace a screen from its top-level page
*through the components it renders* down to the service methods a handler calls.
That needs a usage→definition edge for both component-call shapes.

The pleasant surprise: **the leaf form already worked with zero new code.**
`Card({…})` is a `call_expression` → extraction emits a `calls Card` reference →
the resolver promotes `calls`→`instantiates` when the target is a class/struct
(`src/resolution/index.ts`, the "Promote calls to instantiates" block, added
originally for Python/Ruby `Foo()` instantiation) → and the name-matcher gives
`struct` targets the `instantiates` scoring bonus
(`src/resolution/name-matcher.ts`). So a leaf custom-component usage resolves to
its `struct` definition automatically.

Only the **block form** needed a change, and it's one line:
`arkui_component_expression` is added to `INSTANTIATION_KINDS` in
`src/extraction/tree-sitter.ts` — the same set that already holds Go's
`composite_literal`, Rust's `struct_expression`, and Scala's `instance_expression`.
`extractInstantiation`'s generic path reads the `function` field (first named
child) as the constructor name and emits an `instantiates` reference. This fires
in **both** walkers (`visitNode` and `visitFunctionBody`) because both share
`INSTANTIATION_KINDS` — important, since `build()` bodies are walked by
`visitFunctionBody`, where the extractor's `visitNode` hook does **not** run.

Net behaviour (verified on a sample project):

```
Index.build(method) --instantiates--> Header(struct)   # leaf, no args
Index.build(method) --instantiates--> Card(struct)     # leaf, Card({...})
Index.build(method) --instantiates--> Card(struct)     # block, Card({...}){...}
```

Built-in containers (`Column`/`Row`/`Text`/…) emit an `instantiates` reference
too, but they resolve to nothing (no `struct` by that name) and are dropped —
**no noise, no node explosion.** This is why partial coverage was avoidable: both
shapes resolve, so the flow never breaks mid-tree.

## Files touched

| File | Change |
|---|---|
| `src/types.ts` | `arkts` added to `LANGUAGES` |
| `src/extraction/grammars.ts` | `WASM_GRAMMAR_FILES`, `EXTENSION_MAP['.ets']`, vendored-wasm-path branch, display name |
| `src/extraction/languages/arkts.ts` | new extractor (spreads TS, overrides `functionTypes` + `structTypes`) |
| `src/extraction/languages/index.ts` | register `arkts: arktsExtractor` |
| `src/extraction/tree-sitter.ts` | `arkui_component_expression` → `INSTANTIATION_KINDS` |
| `src/extraction/wasm/tree-sitter-arkts.wasm` | vendored grammar (shipped by `copy-assets`, which globs `*.wasm`) |
| `__tests__/extraction.test.ts` | detection + `ArkTS Extraction` suite (incl. composition) |
| `README.md`, `CHANGELOG.md` | docs |

Note: there is **no** separate include-glob list to edit. The file scan derives
from `EXTENSION_MAP` via `isSourceFile`, so adding `.ets` there is sufficient
(the `DEFAULT_CONFIG.include` step in the older SKILL.md no longer applies).

## Validation

- Extraction proven on a sample HarmonyOS-style project: all symbol kinds
  (`struct`, `class`, `interface`, `enum`, `enum_member`, `type_alias`,
  `function`, `method`, `property`, `constant`) extract, and edges resolve
  cross-file (`loadData → fetch`, `loadData instantiates TaskService`,
  `build → formatTitle`, component composition above).
- 7 tests pass (detection + extraction + composition).
- **Node-version caveat:** the dev box ran Node 25, which the project
  hard-blocks (`src/bin/node-version-check.ts`) for a V8 turboshaft WASM crash.
  The library still parses if you pass `--liftoff-only` directly (and set
  `CODEGRAPH_WASM_RELAUNCHED=1` to skip the CLI re-exec). The full `npm test`
  suite cannot complete on Node 25 — a worker crashes mid-run — but the *same
  crash reproduces on clean `main`, so it is environmental, not ArkTS-related.
  Validate the full suite on Node 20–24.

## Known gaps / follow-ups

Ordered by likely value:

1. **Exported-free-function bodies** — see AST quirk #2. Calls inside
   `export function foo(){…}` aren't attributed to `foo` because the grammar
   detaches the body. Most ArkTS logic lives in struct methods, so this is
   low-impact, but a reattachment pass (match the `function_signature` to the
   sibling `statement_block` by source range) would close it.
2. **Struct decorators not captured** — `@Entry`/`@Component`/`@Preview` on a
   struct, and `@State`/`@Prop`/`@Link` on fields, are not recorded as
   `decorates` edges (`extractStruct` doesn't call `extractDecoratorsFor`).
   Cheap to add if decorator metadata becomes useful (e.g. distinguishing an
   `@Entry` page from a plain component).
3. **State→render reactivity is a dynamic-dispatch frontier** — ArkUI re-renders
   a component when its `@State`/`@Prop`/`@Link` changes; there is no static edge
   from a state mutation to `build()`. This is the ArkUI analog of the React
   `setState`→render synthesizer. **Deliberately uncovered** for now — per the
   dynamic-dispatch playbook, a half-bridged reactive flow is worse than none.
   If pursued, close it end-to-end (state-write → `build` → child component) and
   re-measure, exactly like the excalidraw react-render + jsx-child work.
4. **Emitting `component` kind instead of `struct`** — ArkUI structs *are* UI
   components, and CodeGraph has a `component` NodeKind (used for React/Vue).
   We chose `struct` (accurate to the syntax, and it composes with the existing
   class-like machinery). Revisit only if a consumer specifically needs the
   `component` kind for ArkTS.

## Lessons for the next language

- **If the grammar is TS/JS-derived, spread the existing extractor.** Most of the
  work is identifying the handful of node types that differ. `dump-ast.mjs`
  first, always.
- **The resolver already gives you instantiation edges for free.** Any
  `Foo()`-style construction whose callee resolves to a `class`/`struct` is
  auto-promoted `calls`→`instantiates` (`resolution/index.ts`). You often don't
  need extractor changes for the "leaf" construction form.
- **`INSTANTIATION_KINDS` is the idiomatic home for a language's construction
  node** (`new_expression`, `composite_literal`, `struct_expression`,
  `arkui_component_expression`, …). One entry, works in both walkers.
- **The extractor `visitNode` hook only runs in the top-level walker**, not in
  `visitFunctionBody`. Anything that must fire inside method/function bodies
  (calls, instantiations, component usage) has to ride the shared dispatch
  (`callTypes` / `INSTANTIATION_KINDS`) or be duplicated into both walkers — see
  the `maybeCaptureFnRefs` precedent.
- **Drop unresolved noise silently.** Built-in component names resolving to
  nothing is correct behaviour, not a bug — never invent edges to make a number
  look better.
