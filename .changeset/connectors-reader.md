---
'@vibase/server-d1': minor
---

The deploy scripts can read an instance's `connectors/` folder (`connectors/<id>.ts` or `connectors/<id>/index.ts`, a package installed by a one-line re-export) and refuse every static problem together: a file that does not build, a bad declaration, ids, built-in names, channels and capabilities, missing handlers, colliding Workflow class names and two connectors of one provider that receive the same events. The reader is not yet wired into any deploy path.
