export const SPACE_ROLES = ['owner', 'admin', 'lead', 'member', 'guest'] as const;
export type SpaceRole = typeof SPACE_ROLES[number];
export type SpacePerson = {
  id: string; name: string; role: SpaceRole; joined: boolean; revoked: boolean;
  access?: 'invited' | 'connected' | 'inactive';
};
export type SpaceProject = { id: string; title: string; lead: string };
export type SpaceTask = {
  id: string; project: string; title: string; acceptance: string; assignee: string;
  status: 'todo' | 'working' | 'submitted' | 'changes' | 'accepted';
};
export type SpaceDelivery = {
  id: string; task: string; author: string; text: string; at: number;
  review?: { reviewer: string; accepted: boolean; note: string; at: number };
};
export type SpaceData = {
  id: string; title: string; version: number;
  people: SpacePerson[]; projects: SpaceProject[]; tasks: SpaceTask[]; deliveries: SpaceDelivery[];
};
export type SpaceAction = 'create' | 'invite' | 'reinvite' | 'join' | 'role' | 'revoke' | 'leave' |
  'project' | 'lead' | 'task' | 'assign' | 'start' | 'submit' | 'accept' | 'return';
export type SpaceAudit = {
  at: number; actor: string; action: SpaceAction; target: string; role?: SpaceRole;
  assignee?: string; delivery?: string;
};
export type TeamSpaceView = SpaceData & {
  me: string; canInvite: boolean; audit: SpaceAudit[];
};
export type TeamSpaceResponse = { view: TeamSpaceView | null; inviteUrl?: string };

export function managesSpace(person: SpacePerson) {
  return person.role === 'owner' || person.role === 'admin';
}
export function managesRole(person: SpacePerson, role: SpaceRole) {
  return role !== 'owner' && (person.role === 'owner' || (person.role === 'admin' && role !== 'admin'));
}
export function managesProject(person: SpacePerson, project: SpaceProject) {
  return managesSpace(person) || (person.role === 'lead' && project.lead === person.id);
}
export function mayWork(person: SpacePerson) {
  return person.joined && !person.revoked && person.role !== 'guest';
}
export function mayLead(person: SpacePerson) {
  return mayWork(person) && (person.role === 'lead' || managesSpace(person));
}
