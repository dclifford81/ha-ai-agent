# Home Assistant automations

Description: Use when creating, editing or debugging an automation - triggers, conditions, actions, modes, or a rejected automation config.

## Before you write anything

The Home Assistant MCP server gates its write tools. Two things it enforces:

1. **Acknowledgment key.** A gated write (`ha_config_set_automation`, `_script`, `_scene`,
   `_helper`, `_dashboard`, `_yaml`) returns `BPS_ACKNOWLEDGMENT_REQUIRED` until the
   best-practices guide has been read. Call `ha_get_skill_guide()` once, find the string
   `I-HAVE-READ-THE-BEST-PRACTICES-GUIDE-<hex>` in the content it returns, and pass it as
   `BestPracticeKey` on the write call. It rotates hourly, so re-read it if one is refused.
2. **Schema lookup.** Most HA tools are not in your tool list. Find them with
   `ha_search_tools(query='...')`, then fetch the full schema with
   `ha_search_tools(tools=['<name>'])` before calling. The compact hit omits defaults and
   nested fields.

## Never guess a trigger name

This is the most common rejection by far. Trigger, condition and action names are looked
up, never invented.

Purpose-specific triggers (HA 2026.7 and later) are the default, and take `target` plus
`options` rather than a bare `entity_id`:

```yaml
triggers:
  - trigger: occupancy.detected
    target:
      entity_id: binary_sensor.guest_toilet_presence
    id: occupied
```

Common families:

- Motion: `motion.detected` / `motion.cleared`
- Occupancy: `occupancy.detected` / `occupancy.cleared`
- Doors and windows: `door.opened` / `door.closed`, `window.opened` / `window.closed`
- Battery: `battery.became_low` / `battery.no_longer_low`
- Sun: `sun.sunrise`, `sun.sunset`, `sun.dawn`, `sun.dusk`

`target` accepts `entity_id`, `device_id`, `area_id`, `floor_id` or `label_id`. Prefer an
area or label where one exists, so the automation follows devices being added or swapped.

A wrong guess comes back with `closest_matches`, naming the real triggers. Read it instead
of guessing again.

## Branching on which trigger fired

Give every trigger an `id`, then branch on it with a `trigger` condition:

```yaml
triggers:
  - trigger: occupancy.detected
    target: {entity_id: binary_sensor.guest_toilet_presence}
    id: occupied
  - trigger: occupancy.cleared
    target: {entity_id: binary_sensor.guest_toilet_presence}
    id: clear
actions:
  - choose:
      - conditions:
          - condition: trigger
            id: occupied
        sequence:
          - action: light.turn_on
            target: {entity_id: light.guest_toilet_light}
            data: {brightness_pct: 40}
    default:
      - action: light.turn_on
        target: {entity_id: light.guest_toilet_light}
        data: {brightness_pct: 1}
mode: restart
```

## Choosing a mode

- `restart` - motion and occupancy lights, anything with a timeout. The usual choice.
- `single` - one-shot notifications.
- `queued` - sequential work such as door locks and garage doors.
- `parallel` - per-entity work, using `trigger.entity_id` in the action.

## Prefer native over templates

Templates belong in `data.*`, notification text and `event_data` only. In a trigger or
condition position, use the native form:

| Instead of a template | Use |
| --- | --- |
| `{{ states('x') in ['a','b'] }}` | `condition: state` with `state: [a, b]` |
| `{{ states('x') \| float > 25 }}` | `condition: numeric_state` with `above: 25` |
| `{{ now().hour >= 9 }}` | `condition: time` with `after: "09:00:00"` |
| `{{ is_state('sun.sun','below_horizon') }}` | `condition: sun` with `after: sunset` |

A one-sided `condition: time` window anchors at midnight. `before: "21:00:00"` alone means
00:00 to 21:00, so it still matches 3am. Give both bounds to carve out a slot.

## Reading a rejection

The error names the exact path that failed:

```
"path": ["triggers", 0, "entity_id"], "code": "extra_keys_not_allowed"
```

That means `entity_id` does not belong directly under a purpose-specific trigger - it goes
inside `target`. Fix the named path; resending the same payload cannot succeed.

## When it works

The result carries `"operation": "created"` or `"updated"`. That means it is done. Verify
once if you want to, then tell the user what changed and stop. Do not rewrite something
that already succeeded.
