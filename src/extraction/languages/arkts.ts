import { typescriptExtractor } from './typescript';
import type { LanguageExtractor } from '../tree-sitter-types';

/**
 * ArkTS (`.ets`) — the primary language of OpenHarmony / HarmonyOS apps.
 *
 * The `tree-sitter-arkts` grammar is a superset of `tree-sitter-typescript`, so
 * the vast majority of node types (classes, interfaces, enums, type aliases,
 * methods, fields, imports, calls, variables) are identical to TypeScript — we
 * reuse the TypeScript extractor's hooks verbatim (`getSignature`,
 * `getVisibility`, `isExported`, `extractImport`, `classifyMethodNode`,
 * `resolveBody`, …) and only override what ArkTS adds or parses differently:
 *
 *  - **`struct_declaration`** — ArkUI components (`@Component struct Foo { build(){…} }`)
 *    are declared with the `struct` keyword. Mapped to `structTypes` so each
 *    component becomes a `struct` node and its members (`build`, lifecycle
 *    callbacks, `@State` fields) are extracted as contained methods/properties.
 *  - **`function_signature`** — this grammar parses a top-level
 *    `export function foo(): T { … }` as a `function_signature` (the body is
 *    emitted as a detached sibling block). Adding it to `functionTypes` ensures
 *    exported free functions still surface as `function` symbols. Plain
 *    (non-exported) `function foo(){…}` already parses as a named
 *    `function_expression`, which TypeScript's config covers.
 *
 * ArkUI component *composition* inside `build()` is captured end-to-end: a leaf
 * usage `Card({ … })` is a `call_expression` that the resolver promotes from a
 * `calls` to an `instantiates` edge once it resolves to a `struct`, and the
 * block form `Card({ … }) { … }` parses as a dedicated `arkui_component_expression`
 * (registered in `INSTANTIATION_KINDS` in tree-sitter.ts). Both link a component
 * to the `struct` definition of the child component it renders; built-in
 * containers (`Column`, `Row`, `Text`, …) resolve to nothing and are dropped, so
 * there's no noise. Standard calls inside `build()` (`this.method()`, free
 * functions, `new X()`, `router.pushUrl()`) are captured as usual.
 */
export const arktsExtractor: LanguageExtractor = {
  ...typescriptExtractor,
  functionTypes: ['function_declaration', 'arrow_function', 'function_expression', 'function_signature'],
  structTypes: ['struct_declaration'],
};
