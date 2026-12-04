// [[CHN861]] ([[CHN857]] D22): the Remove mailbox and mail confirmation. Remove is enabled once the typed value is the row's address by the server's
// rule; the value is sent as typed. `onConfirm` rejects with the words to show when the request was refused (the dialog stays open).
import { useState } from 'react'
import { ConfirmDialog, Field } from '@vibase/ui/components'
import { confirmsAddress, PURGE_BODY } from './view-model.js'

export interface PurgeDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  address: string
  onConfirm: (typed: string) => Promise<void>
}

export function PurgeDialog({ open, onOpenChange, address, onConfirm }: PurgeDialogProps) {
  const [typed, setTyped] = useState('')
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Remove ${address} and its mail?`}
      description={PURGE_BODY}
      cancelLabel="Cancel"
      confirmLabel="Remove"
      destructive
      confirmDisabled={!confirmsAddress(typed, address)}
      onConfirm={() => onConfirm(typed)}
    >
      <Field label={`Type ${address} to confirm`} value={typed} onChange={setTyped} autoComplete="off" />
    </ConfirmDialog>
  )
}
