# Home Assistant helpers, scenes and scripts

Description: Use when the task needs a helper (input_*, counter, timer, schedule, template sensor, threshold, statistics), a scene, or a script rather than an automation.

## Pick the right primitive before writing an automation

An automation that computes something on a schedule is usually the wrong answer. Check
these first:

| The user wants | Use |
| --- | --- |
| A value derived from other entities | `ha_config_set_helper(helper_type='template')` |
| A threshold that flips a binary sensor | `threshold` helper |
| Averaging or summing a sensor over time | `statistics` helper |
| Min, max or sum of several sensors | `min_max` helper |
| A counter, timer or on/off flag | `counter` / `timer` / `input_boolean` |
| A schedule or calendar block | `schedule` helper |
| A stored date or time | `input_datetime` |
| A fixed snapshot of entity states with no trigger | `ha_config_set_scene` |
| A reusable sequence with no trigger of its own | `ha_config_set_script` |

Discover the exact tool with `ha_search_tools(query='create helper')`, then fetch its
schema with `ha_search_tools(tools=['ha_config_set_helper'])` before calling.

## Template helpers over YAML

Before writing a `template:` block in YAML, prefer a Template Helper through the config
flow - it is editable in the UI afterwards, where a YAML entry is not.

Write `template:` YAML only when the flow has no field for it: a trigger-based template, a
template with `attributes:`, or several entities in one block.

Do **not** submit `unique_id` to the helper flow. It is not a field there - the config
entry supplies one. It is the most common key wrongly carried over from a YAML example.

## Scenes

A scene stores the state of entities, not the actions to reach it. Use one when the user
wants "make it look like this", and an automation or script when they want steps performed.

## Scripts

A script is a sequence with no trigger. Anything that should run on demand, or from
several automations, belongs in a script rather than being duplicated in each automation.

Pass inputs with `fields:` and read them with `{{ my_input }}`. Return values with
`stop: ... response_variable:`.

## Availability

A template sensor or binary sensor with no `availability` reports a value even when its
source is missing, which silently breaks automations that consume it. Guard it:

```yaml
availability: >
  {{ has_value('sensor.source_a') and has_value('sensor.source_b') }}
```
