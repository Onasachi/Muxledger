import {
  createInvitation,
  decideAccessRequest,
  forgetAccessRequest,
  listAccessRequests,
  listInvitations,
} from '@muxledger/core';
import { parse, UsageError } from '../args.js';
import { type Command, operator, print, withDatabase } from './shared.js';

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

/** Requests for an invitation that wait (or, with --decided yes, those that were decided). */
export const inviteRequests: Command = async (argv) => {
  const { options } = parse(argv, { decided: { default: 'no' } }, []);
  const requests = await withDatabase((db) =>
    listAccessRequests(db, { decided: options.decided === 'yes' }),
  );
  print(
    requests.map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
      project: r.project,
      address: r.address,
      asked_at: r.createdAt.toISOString(),
      ...(r.decision && { decision: r.decision, decided_at: r.decidedAt?.toISOString() }),
    })),
  );
};

/** Approves a request: an invitation for one developer, whose code is shown once. */
export const inviteApprove: Command = async (argv) => {
  const { args, options } = parse(argv, { days: { default: '14' } }, ['request']);
  const decided = await withDatabase((db) =>
    decideAccessRequest(db, {
      id: args.request,
      approve: true,
      actor: operator(),
      days: whole(options.days, 'days'),
    }),
  );
  print({
    code: decided.code,
    for: decided.request.name,
    email: decided.request.email,
    expires_at: decided.expiresAt?.toISOString(),
    shown: 'once: only its hash is kept',
  });
};

export const inviteDecline: Command = async (argv) => {
  const { args } = parse(argv, {}, ['request']);
  const decided = await withDatabase((db) =>
    decideAccessRequest(db, { id: args.request, approve: false, actor: operator() }),
  );
  print({ declined: decided.request.id, email: decided.request.email });
};

/** Deletes a request, for whoever wants it gone. */
export const inviteForget: Command = async (argv) => {
  const { args } = parse(argv, {}, ['request']);
  const forgotten = await withDatabase((db) => forgetAccessRequest(db, args.request));
  print(forgotten ? 'forgotten' : 'no such request');
};
