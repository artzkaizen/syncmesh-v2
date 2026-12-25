# @syncmesh/octane

The `@syncmesh/react` hooks for [Octane](https://octanejs.dev): the same source with its `react` imports pointed at
`octane`. The `octane` peer dependency is what makes Octane's compiler own this package (it inserts the hook slots
Octane's runtime needs); pointing a bundler alias at `octane` is not enough.

A test holds every file equal to its counterpart in `packages/react/src`. The hooks' behaviour is tested in
`@syncmesh/react`; tests that render under Octane's runtime are still to port onto `@octanejs/testing-library`.
