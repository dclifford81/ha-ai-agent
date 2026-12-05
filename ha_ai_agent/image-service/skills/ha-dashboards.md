# Home Assistant dashboards and cards

Description: Use when adding or editing a Lovelace dashboard, view or card, or when looking up which card type fits a set of entities.

## Find the tool first

Dashboards are edited through `ha_config_set_dashboard` and read with
`ha_config_get_dashboard`. Neither is in your tool list by default - find them with
`ha_search_tools(query='dashboard')` and fetch the schema before calling.

## Before choosing a card

Look at the entities you are displaying. The card follows from what they are, not from
what looks nice:

| Entities | Card |
| --- | --- |
| One entity, any domain | `entities` |
| Lights, switches, covers | `tile` (modern) or `entities` |
| Several numeric sensors over time | `history-graph` |
| A camera | `picture-entity` |
| Anything with a state and a toggle | `button` or `tile` |
| A grid of mixed cards | `grid` inside a `sections` view |
| Conditional visibility | `conditional` wrapping the real card |

Do not invent a card type. If unsure, `ha_search_tools(query='card types')` or check the
domain documentation rather than guessing a name.

## Views

A `sections` view lays cards out in a responsive grid and is the current default. A
`masonry` view is the older free-flowing one. Pick `sections` for new dashboards.

## Referencing entities

Use `entity_id`. Do not use `device_id` in a dashboard - it does not survive a device being
replaced, and it is not what the card schema expects.

## Editing safely

Read the dashboard first with `ha_config_get_dashboard`, change only the part the user
asked about, and write the whole config back. A dashboard write replaces the config, so a
partial write silently deletes everything else in it.
