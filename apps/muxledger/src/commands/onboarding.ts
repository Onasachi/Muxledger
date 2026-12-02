import { createInvitation, listInvitations } from '@muxledger/core';
import { parse, UsageError } from '../args.js';
import { type Command, print, withDatabase } from './shared.js';

const whole = (text: string, name: string): number => {
  if (!/^[1-9]\d{0,5}$/.test(text))
    throw new UsageError(`--${name} must be a whole number above 0`);
  return Number(text);
};

/** A code that lets developers sign up with a wallet. It is shown once: only its hash is kept. */
export const inviteCreate: Command = async (argv) => {
  const { options } = parse(
    argv,
    { uses: { default: '1' }, days: { default: '14' }, note: { default: '' } },
    [],
  );
  const uses = whole(options.uses, 'uses');
  const made = await withDatabase((db) =>
    createInvitation(db, { uses, days: whole(options.days, 'days'), note: options.note }),
  );
  print({
    code: made.code,
    uses,
    expires_at: made.expiresAt.toISOString(),
    note: options.note,
    shown: 'once: only its hash is kept',
  });
};

export const inviteList: Command = async (argv) => {
  parse(argv, {}, []);
  const invitations = await withDatabase(listInvitations);
  print(
    invitations.map((i) => ({
      id: i.id,
      note: i.note,
      uses_left: i.uses_left,
      developers: i.developers,
      expires_at: i.expires_at.toISOString(),
      created_at: i.created_at.toISOString(),
    })),
  );
};
