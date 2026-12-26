// Scenarios for `orca plugin check`: the panel is drawn once for each, with
// made-up answers of the worker in place of a real Heyfleet.
import { defineCheck } from 'orca/testing'

const CODE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRST'

export default defineCheck({
  'not set up': { requests: { state: { setup: false } } },
  'set up': {
    requests: {
      state: {
        setup: true,
        app: 'Orca',
        connected: true,
        problem: null,
        address: 'sam/laptop/orca',
        code: CODE,
        atOnceLine: 'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back in the panel at any time.',
        friends: [
          { address: 'sam/desk/codex', code: CODE.replace('A', 'B'), state: 'friend', jobs: 'ask', account: null },
          { address: 'sam/desk/copilot', code: CODE.replace('A', 'C'), state: 'friend', jobs: 'at-once', account: null },
        ],
        addedYou: [{ address: 'sam/studio/antigravity', account: null, received: 1766656800000, code: CODE.replace('A', 'D') }],
        mailboxes: [
          { bot: 'kq', name: 'home', chat: 'c0ffee00-0000-4000-8000-000000000001', title: 'Daily work', since: null, sinceText: null, homeChat: true },
          { bot: 'kq', name: 'review', chat: 'c0ffee00-0000-4000-8000-000000000002', title: 'Review', since: 1766656800000, sinceText: '2025-12-25 09:00', homeChat: false },
          { bot: 'main', name: 'home', chat: null, title: null, since: null, sinceText: null, homeChat: false },
        ],
      },
      change: { status: 'ok', text: 'ok' },
    },
  },
})
