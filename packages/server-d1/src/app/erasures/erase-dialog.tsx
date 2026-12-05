// [[CORE880]] ([[CORE875]] D12, D26): the last step before an irreversible request. Focus starts on Cancel (`ConfirmDialog`); Erase is enabled once the
// typed value is one of the person's by the server's rule, and the value is sent as typed. `onConfirm` answers `'mismatch'` when the server refused the
// value: the dialog stays open with that said at the field. A rejection keeps it open with its words; a resolution closes it.
import { useState } from 'react'
import { ConfirmDialog, Field } from '@vibase/ui/components'
import { confirms } from './view-model.js'

const MISMATCH = 'That is not one of their addresses.'

export interface EraseDialogProps {
  open: boolean
  onOpenChange(open: boolean): void
  /** What the typed value may equal; the first one is named in the field's label. */
  values: readonly string[]
  onConfirm(typed: string): Promise<'mismatch' | undefined>
}

export function EraseDialog({ open, onOpenChange, values, onConfirm }: EraseDialogProps) {
  const [typed, setTyped] = useState('')
  const [mismatch, setMismatch] = useState(false)
  const [wasOpen, setWasOpen] = useState(open)
  // The typed confirmation never survives the dialog closing, however it closed.
  if (open !== wasOpen) {
    setWasOpen(open)
    if (!open) {
      setTyped('')
      setMismatch(false)
    }
  }
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Erase this person?"
      description="This cannot be undone."
      cancelLabel="Cancel"
      confirmLabel="Erase"
      destructive
      confirmDisabled={!confirms(typed, values)}
      onConfirm={async () => {
        setMismatch(false)
        if ((await onConfirm(typed)) !== 'mismatch') return
        setMismatch(true)
        // An empty message keeps the dialog open and adds no second alert: the field says it.
        throw new Error('')
      }}
    >
      <Field
        label={`Type ${values[0]} to confirm`}
        value={typed}
        onChange={(value) => {
          setTyped(value)
          setMismatch(false)
        }}
        autoComplete="off"
        {...(mismatch ? { error: MISMATCH } : {})}
      />
    </ConfirmDialog>
  )
}
