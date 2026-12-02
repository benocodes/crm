---
'@vibase/server-d1': minor
'@vibase/sdk': minor
---

Forms apply no tags. `form_tags` leaves the genesis schema, `forms.create` and `forms.update` no longer take `tag_ids` (a body that sends it is refused with `400 validation_error`, like any unknown field), the form record and its `form.*` events no longer carry it, and a submission links no tag. To tag by form, act outside Vibase: on an `interaction.created` event with channel `form`, the interaction's `created_by` is the form's id, so a workflow or an agent holding `events:read`, `interactions:read`, `contacts:read`, `tags:read` and `associations:write` can read the event, take the `from` participant's identity, get its contact with `identities.get` and link a tag with `associations.create`. The genesis changed in place: reinstall earlier instances, do not upgrade them.
