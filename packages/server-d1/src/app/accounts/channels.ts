// [[UI828]] D2: the channels this instance can set up, a static list in the app. Each one's state is read from its own `GET /connector-settings/<id>`
// (Gmail's through `useGmailSettings`); there is no listing endpoint.
export interface Channel {
  id: string
  label: string
}

export const GMAIL_CHANNEL: Channel = { id: 'gmail', label: 'Gmail' }

export const CHANNELS: readonly Channel[] = [GMAIL_CHANNEL]

export const findChannel = (id: string): Channel | undefined => CHANNELS.find((c) => c.id === id)

/** [[UI828]] D1: a channel's setup view. */
export const channelHref = (channel: Channel): string => `/app/accounts?channel=${encodeURIComponent(channel.id)}`
