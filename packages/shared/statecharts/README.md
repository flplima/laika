# statecharts

The runtime every state machine in Laika is built on. A machine is a plain-data `StatechartSpec` (the `*MachineSpec` in a `<domain>.machine.ts`), validated by `Effect.Schema` and turned into an XState machine at runtime by `createStatechartMachine(spec, impl)`. There are no `.scxml` or `.machine.json` files and no codegen.

Three machines use it today: the client app machine ([`app.machine.ts`](../../client/client-core/app/app.machine.ts)), the server's conversation gate ([`gate.machine.ts`](../../server/gate/gate.machine.ts)) and the journey test model ([`journey.machine.ts`](../../client/client-core/journey/journey.machine.ts)).

## structure

| file                                                   | what it holds                                                                                                                                  |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| [`statechart.schema.ts`](./statechart.schema.ts)       | the `StatechartSpec` types, `JsonMachineSchema`, `compileJsonMachine()`, `sha256Hex12()` and `createStatechartMachine(spec, impl)`             |
| [`statechart.runtime.ts`](./statechart.runtime.ts)     | `Step`, which runs a transition's actions and effects in order, threading the context from one to the next                                     |
| [`statechart.recording.ts`](./statechart.recording.ts) | `recordTransitions()` and `structural()` record transitions without free text or secrets. `replay()` runs a recording against today's machines |
| [`statechart.test.ts`](./statechart.test.ts)           | tests for the schema, the compiler, `createStatechartMachine` and replay                                                                       |
| [`architecture.test.ts`](./architecture.test.ts)       | runs the root [`eslint.config.mjs`](../../../eslint.config.mjs) on the repo, and checks its rules catch each kind of violation                 |

## stack

- `xstate@6.0.0-beta.3` and `@xstate/effect@1.0.0-beta.2`: the machine `createStatechartMachine` builds.
- `effect@4.1.0`: `Effect.Schema` validates each spec at startup.

## why typed specs and no codegen

- **One file per machine.** The spec and its wiring live in one `<domain>.machine.ts`, next to its `.actions.ts` and `.effects.ts`.
- **Types catch typos.** `StatechartSpec<keyof Actions, keyof Effects, keyof Guards, StateId, ...>` autocompletes action, effect, guard and state names inside the spec, and a wrong one fails to compile.
- **The spec stays pure data.** The ESLint rule `laika/pure-statechart-spec` forbids inline functions in a `*MachineSpec`. `JsonMachineSchema` validates it at startup and stamps a 12-hex SHA-256 version.

## tests

```bash
npm run test:shared   # from the repo root
```
