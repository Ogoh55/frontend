# Test mocks

Short guide to the stubs in this directory. See the [Jest manual mocks docs](https://jestjs.io/docs/manual-mocks) for `__mocks__` discovery rules.

| File | Purpose | Wiring |
| --- | --- | --- |
| `fileMock.js` | Returns `test-file-stub` for static assets. | `jest.config.js` → `moduleNameMapper` for `png|jpg|jpeg|gif|svg|ico|webp`. |
| `styleMock.js` | Returns `{}` for stylesheets. | `jest.config.js` → `moduleNameMapper` for `css|scss|sass|less`. |
| `stellarSdkMock.js` | Stubs `@stellar/stellar-sdk` (Contract, Networks, SorobanRpc, TransactionBuilder, etc.) so unit tests do not load the real SDK. | `jest.config.js` → `moduleNameMapper` for exact SDK import and subpaths. |
| `walletKitMock.js` | Stubs `@creit.tech/stellar-wallets-kit` (kit init, wallet selection, signing, disconnect). | `jest.config.js` → `moduleNameMapper` for exact kit import and subpaths. |

## Automatic vs manual

Jest only auto-discovers a root `__mocks__` folder for **Node modules** when it sits adjacent to `node_modules`. These files are wired through `moduleNameMapper`, so they apply to every Jest test that imports the mapped specifier — no `jest.mock()` call needed. To use a manual mock for something else, call `jest.mock('module-name')` in the test or add an explicit `moduleNameMapper` entry.

## Vitest

`npm test` runs `vitest run` with `vitest.config.ts` and `vitest.setup.ts`. That setup imports `jest-dom/vitest`, cleanup, and `jest-axe`; it does **not** import any file above, and Vitest ignores `jest.config.js`. These mocks are therefore Jest-only today. To opt in under Vitest, add `vi.mock()` in the relevant test or an alias in `vitest.config.ts`.
