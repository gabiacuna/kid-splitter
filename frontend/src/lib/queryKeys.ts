export const validationKey = (cohortId: string) => ['validation', cohortId];
export const cohortsKey = ['cohorts'] as const;
export const cohortKey = (cohortId: string | undefined) => ['cohort', cohortId];
export const membersKey = (cohortId: string) => ['members', cohortId];
export const invitesKey = (cohortId: string) => ['invites', cohortId];
export const shareLinksKey = (cohortId: string) => ['share-links', cohortId];
export const invitePreviewKey = (token: string) => ['invite-preview', token];
export const accountSummaryKey = ['account-summary'] as const;
