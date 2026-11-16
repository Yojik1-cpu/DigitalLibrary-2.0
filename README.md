# DigitalLibrary-2.0

## Frontend shell

The first UI stage is a dependency-free static shell in `frontend/`. Open
`frontend/index.html` in a browser to explore the catalog, reader preview, and
local-only sign-in form. The TypeScript boundary for the future backend
integration is in `frontend/contracts.ts`; it intentionally defines
capabilities without assuming HTTP routes or payload details.