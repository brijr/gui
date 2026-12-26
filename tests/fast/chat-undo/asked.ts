import { checkHistories } from './setup'

await checkHistories('Changes between messages that Undo asks about', [
  [
    'the message since works on the same file',
    { a: '0' },
    [{ turn: { a: '1' } }, { mine: { a: '1 mine' } }, { turn: { a: '2 mine' } }],
    [['a'], []],
  ],
  [
    'changes in two places, to several files',
    { a: '0', b: '0', c: '0' },
    [
      { turn: { a: '1', b: '1' } },
      { mine: { a: 'mine', c: 'mine' } },
      { turn: { c: '2' } },
      { mine: { b: 'mine', c: 'mine 2' } },
      { turn: { d: '3' } },
    ],
    [['a', 'b', 'c'], ['c'], []],
  ],
  [
    'changes between two messages, and since the last',
    { a: '0', b: '0' },
    [
      { turn: { a: '1', b: '1' } },
      { mine: { a: 'mine' } },
      { turn: { c: '2' } },
      { mine: { b: 'mine' } },
    ],
    [['a', 'b'], []],
  ],
  [
    'files are deleted, renamed and changed that the message made',
    { a: '0', b: '0' },
    [
      { turn: { a: '1', b: '1', new: '1', gone: '1' } },
      { mine: { a: null, b: null, renamed: '1', new: 'mine', gone: null } },
      { turn: { c: '2' } },
    ],
    // `gone` wasn't there before the message either, and only the user has touched `renamed`.
    [['a', 'b', 'new'], []],
  ],
  [
    'a file the message deleted is put back',
    { a: '0', b: '0' },
    [{ turn: { a: null, b: null } }, { mine: { a: '0', b: 'mine' } }, { turn: { c: '2' } }],
    [['b'], []],
  ],
  [
    'the user changes a file again that a later message had put back',
    { a: '0' },
    [
      { turn: { a: '1' } },
      { mine: { a: 'mine' } },
      { turn: { a: '1' } },
      { mine: { a: 'mine' } },
      { turn: { b: '3' } },
    ],
    // Undoing the second puts back the very same change.
    [['a'], [], []],
  ],
  [
    'a later message brings back the change that another took away',
    { a: '0' },
    [{ turn: { a: '1' } }, { mine: { a: 'mine' } }, { turn: { a: '1' } }, { turn: { a: 'mine' } }],
    [['a'], [], []],
  ],
])
