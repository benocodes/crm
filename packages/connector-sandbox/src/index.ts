// @vibase/connector-sandbox (CHN1071 D23): an email connector with no provider behind it. A person connects an address to it; an agent injects inbound mail through `messages.inject` and replies with `messages.send`.
// It keeps no state: every message it builds goes through the host's `capture`, as a real provider's webhook would. Its data belongs to its connection (provider `sandbox`) and goes with the connection's purge.
import {
  defineConnector,
  defineProvider,
  type CapturedMessage,
  type CapturedParticipant,
  type ConnectorHost,
  type InjectInput,
  type SendInput,
  type SendOutcome,
} from '@vibase/connector'

const provider = defineProvider({ id: 'sandbox' })
/** The domain of every Message-ID the sandbox mints: `.invalid` never resolves, so nothing here can be mistaken for real mail. */
const DOMAIN = 'sandbox.invalid'

const unique = (list: readonly string[]): string[] => [...new Set(list)]
const encoder = new TextEncoder()
const ascii = (s: string): boolean => /^[\x20-\x7e]*$/.test(s)
const header = (s: string): string => {
  const flat = s.replace(/[\r\n]+/g, ' ')
  return ascii(flat) ? flat : `=?UTF-8?B?${btoa(String.fromCharCode(...encoder.encode(flat)))}?=`
}
const mailbox = (p: { address: string; name?: string | undefined }): string =>
  p.name ? `${header(p.name)} <${p.address}>` : p.address

interface Built {
  message_id: string
  from: { address: string; name?: string | undefined }
  to: readonly string[]
  cc: readonly string[]
  bcc: readonly string[]
  subject: string
  text: string
  occurred_at: string
  in_reply_to: string | null
  /** Nearest first, as `CapturedMessage.thread_hints`. */
  hints: readonly string[]
}

/** The raw original: an RFC 5322 message with its own Message-ID, `In-Reply-To` and `References` (oldest first). */
function eml(m: Built): Uint8Array {
  const lines = [
    `From: ${mailbox(m.from)}`,
    `To: ${m.to.join(', ')}`,
    ...(m.cc.length > 0 ? [`Cc: ${m.cc.join(', ')}`] : []),
    `Subject: ${header(m.subject)}`,
    `Date: ${new Date(m.occurred_at).toUTCString()}`,
    `Message-ID: <${m.message_id}>`,
    ...(m.in_reply_to ? [`In-Reply-To: <${m.in_reply_to}>`] : []),
    ...(m.hints.length > 0
      ? [
          `References: ${[...m.hints]
            .reverse()
            .map((h) => `<${h}>`)
            .join(' ')}`,
        ]
      : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    m.text,
  ]
  return encoder.encode(lines.join('\r\n'))
}

function captured(m: Built, providerMessageId: string, providerThreadId: string, sent: boolean): CapturedMessage {
  const email = (value: string, role: CapturedParticipant['role']): CapturedParticipant => ({
    kind: 'email',
    value,
    role,
  })
  return {
    provider_message_id: providerMessageId,
    provider_thread_id: providerThreadId,
    external_id: m.message_id,
    in_reply_to: m.in_reply_to,
    thread_hints: [...m.hints],
    occurred_at: m.occurred_at,
    subject: m.subject,
    participants: [
      {
        kind: 'email',
        value: m.from.address,
        ...(m.from.name ? { name: m.from.name } : {}),
        role: 'from',
      },
      ...m.to.map((v) => email(v, 'to')),
      ...m.cc.map((v) => email(v, 'cc')),
      ...m.bcc.map((v) => email(v, 'bcc')),
    ],
    sent_by_connection: sent,
    text: m.text,
    attachments: [],
    original: { bytes: eml(m), ext: 'eml', content_type: 'message/rfc822' },
  }
}

async function inject(input: InjectInput, host: ConnectorHost): Promise<void> {
  const id = crypto.randomUUID()
  const parent = input.in_reply_to
  const message: Built = {
    message_id: `${id}@${DOMAIN}`,
    from: { address: input.from.address.toLowerCase(), ...(input.from.name ? { name: input.from.name } : {}) },
    to: input.to.map((a) => a.toLowerCase()),
    cc: (input.cc ?? []).map((a) => a.toLowerCase()),
    bcc: [],
    subject: input.subject,
    text: input.text,
    occurred_at: input.occurred_at,
    in_reply_to: parent ? parent.external_id : null,
    hints: parent ? unique([parent.external_id, ...parent.thread_hints]) : [],
  }
  await host.capture(input.connection_id, [captured(message, `inject-${id}`, `thread-${id}`, false)])
}

async function send(input: SendInput, host: ConnectorHost): Promise<SendOutcome> {
  const { post } = input
  const providerMessageId = `sent-${input.client_ref}`
  const message: Built = {
    message_id: input.client_ref,
    from: { address: post.from.toLowerCase() },
    to: post.to,
    cc: post.cc,
    bcc: post.bcc,
    subject: post.subject,
    text: post.text,
    occurred_at: new Date().toISOString(),
    in_reply_to: post.in_reply_to ?? null,
    hints: unique([
      ...(post.anchor_external_id ? [post.anchor_external_id] : []),
      ...[...(post.references ?? [])].reverse(),
    ]),
  }
  // A reply keeps the anchor's provider thread, so the sandbox's own sent copy lands where the anchor was read from.
  const thread = post.provider_thread_id ?? `thread-${input.client_ref}`
  await host.capture(input.connection_id, [captured(message, providerMessageId, thread, true)])
  return { kind: 'sent', result: { provider_message_id: providerMessageId } }
}

export default defineConnector({
  id: 'sandbox',
  provider,
  channels: ['email'],
  capabilities: ['capture', 'send'],
  // Any address is accepted; the account is the lower-cased address and there is no credential.
  connect: ({ address, capabilities }) => ({ account_id: address.toLowerCase(), capabilities }),
  inject,
  send,
})
