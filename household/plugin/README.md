# Household

Manolo household app for stock Pi Roam 1.11.0. Mount this folder as a Roam plugin; it renders
`/?app=manolo.household.shopping` (shared shopping list plus private weekend scheduling).
The server facet reads the per-home member fixture from `PI_HOUSEHOLD_MEMBER_FILE` or
`/pilot-member.json`: `{url, token, calendarFile?|calendar?, disclosure?}`.
Local disclosure is self-contained in `disclosure.ts`; event titles and markers never leave the home.
See `../interface.md` for the service contract, env and UI selectors.
