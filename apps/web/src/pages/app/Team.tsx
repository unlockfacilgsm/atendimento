import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Building, KeyRound, LogOut, Mail, Pencil, Plus, RotateCw, ShieldCheck, Trash2, UserPlus, UsersRound, X } from 'lucide-react';
import { DepartmentsTab } from './Departments';
import { PERMISSIONS, PERMISSION_GROUPS, type Permission } from '@plataforma/shared';
import { api, errorMessage } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { fmtRelative } from '../../lib/format';
import {
  Avatar, Badge, Button, Card, CardHeader, Checkbox, ConfirmDialog, EmptyState, ErrorBlock, Field, Input, LoadingBlock,
  Modal, PageHeader, SecretReveal, Select, Tabs, Textarea, cx, useToast,
} from '../../components/ui';

interface Member {
  id: string; user_id: string; name: string; email: string; status: 'active' | 'disabled'; is_owner: boolean;
  role_id: string; role_key: string; role_name: string; extra_permissions: Permission[]; revoked_permissions: Permission[];
  last_seen_at: string | null; active_sessions: number; must_change_password: boolean;
}
interface Invite {
  id: string; email: string; name: string | null; role_name: string; invited_by_name: string | null;
  status: 'pending' | 'accepted' | 'revoked' | 'expired'; created_at: string; expires_at: string; last_sent_at: string;
}
interface Role { id: string; key: string; name: string; description: string; permissions: Permission[]; is_system: boolean; members: number }

const useRoles = () => useQuery({ queryKey: ['roles'], queryFn: () => api.get<{ roles: Role[] }>('/api/team/roles') });

export function TeamPage() {
  const [tab, setTab] = useState<'members' | 'departments' | 'roles'>('members');
  return (
    <div className="animate-in">
      <PageHeader title="Equipe" description="Quem acessa a plataforma e o que cada pessoa pode fazer." />
      <Tabs value={tab} onChange={setTab} items={[
        { value: 'members', label: 'Funcionários', icon: <UsersRound className="size-4" /> },
        { value: 'departments', label: 'Departamentos', icon: <Building className="size-4" /> },
        { value: 'roles', label: 'Papéis e permissões', icon: <ShieldCheck className="size-4" /> },
      ]} />
      {tab === 'members' ? <MembersTab /> : tab === 'departments' ? <DepartmentsTab /> : <RolesTab />}
    </div>
  );
}

// ================================================================= funcionários
function MembersTab() {
  const { me } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const members = useQuery({ queryKey: ['team-members'], queryFn: () => api.get<{ members: Member[] }>('/api/team/members') });
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Member | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'reset' | 'disconnect'; member: Member } | null>(null);
  const [secret, setSecret] = useState<{ name: string; password: string } | null>(null);
  const [inviteLink, setInviteLink] = useState<{ email: string; url: string; emailSent: boolean } | null>(null);

  const action = useMutation({
    mutationFn: async ({ kind, member }: { kind: 'reset' | 'disconnect'; member: Member }) => kind === 'reset'
      ? api.post<{ temporaryPassword: string }>(`/api/team/members/${member.id}/reset-password`)
      : api.post<{ revoked: number }>(`/api/team/members/${member.id}/revoke-sessions`),
    onSuccess: (data, v) => {
      setConfirm(null);
      void qc.invalidateQueries({ queryKey: ['team-members'] });
      if ('temporaryPassword' in data) setSecret({ name: v.member.name, password: data.temporaryPassword });
      else toast('success', `${data.revoked} sessão(ões) encerrada(s).`);
    },
    onError: e => { setConfirm(null); toast('error', errorMessage(e)); },
  });

  if (members.isLoading) return <LoadingBlock />;
  if (members.error) return <ErrorBlock error={members.error} onRetry={() => void members.refetch()} />;
  const list = members.data!.members;

  return (
    <Card>
      <CardHeader title={`Funcionários (${list.filter(m => m.status === 'active').length} ativos)`} actions={<Button size="sm" icon={<UserPlus className="size-4" />} onClick={() => setAdding(true)}>Adicionar</Button>} />
      {list.length === 0 ? <EmptyState icon={<UsersRound className="size-5" />} title="Nenhum funcionário" /> : (
        <ul className="divide-y divide-border">
          {list.map(m => (
            <li key={m.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
              <Avatar name={m.name} size={36} />
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-text">
                  <span className="truncate">{m.name}</span>
                  {m.user_id === me?.user.id && <Badge>você</Badge>}
                  {m.is_owner && <Badge tone="primary">proprietário</Badge>}
                  {m.status === 'disabled' && <Badge tone="danger">desativado</Badge>}
                  {m.must_change_password && m.status === 'active' && <Badge tone="warning">aguardando 1º acesso</Badge>}
                </p>
                <p className="truncate text-xs text-muted">{m.email}</p>
              </div>
              <div className="hidden w-36 text-right sm:block">
                <p className="text-[13px] text-text">{m.role_name}</p>
                <p className="text-xs text-muted">{m.active_sessions > 0 ? `${m.active_sessions} sessão(ões) · ` : ''}visto {fmtRelative(m.last_seen_at)}</p>
              </div>
              <div className="flex gap-1">
                <Button size="sm" variant="ghost" title="Editar" onClick={() => setEditing(m)}><Pencil className="size-4" /></Button>
                {m.user_id !== me?.user.id && <>
                  <Button size="sm" variant="ghost" title="Redefinir senha" onClick={() => setConfirm({ kind: 'reset', member: m })}><KeyRound className="size-4" /></Button>
                  <Button size="sm" variant="ghost" title="Desconectar" disabled={m.active_sessions === 0} onClick={() => setConfirm({ kind: 'disconnect', member: m })}><LogOut className="size-4" /></Button>
                </>}
              </div>
            </li>
          ))}
        </ul>
      )}

      <InvitesList onLink={setInviteLink} />
      <AddMemberModal open={adding} onClose={() => setAdding(false)} onCreated={(name, password) => { if (password) setSecret({ name, password }); }} onInvited={setInviteLink} />
      <Modal open={!!inviteLink} onClose={() => setInviteLink(null)} title="Convite enviado" footer={<Button onClick={() => setInviteLink(null)}>Pronto</Button>}>
        {inviteLink && <div className="space-y-3">
          <p className="text-sm text-muted">{inviteLink.emailSent
            ? <>Enviamos o convite para <b className="text-text">{inviteLink.email}</b>. Se preferir, copie o link e envie por outro canal.</>
            : <>Não conseguimos enviar o e-mail para <b className="text-text">{inviteLink.email}</b> agora. Copie o link abaixo e envie para a pessoa.</>}</p>
          <SecretReveal label="Link do convite (uso único, vale 7 dias)" value={inviteLink.url} note="Envie só para a pessoa convidada: quem tiver o link entra na equipe com este papel." />
        </div>}
      </Modal>
      {editing && <EditMemberModal member={editing} onClose={() => setEditing(null)} />}
      <ConfirmDialog
        open={!!confirm} onClose={() => setConfirm(null)} loading={action.isPending}
        onConfirm={() => confirm && action.mutate(confirm)}
        title={confirm?.kind === 'reset' ? 'Redefinir senha' : 'Desconectar funcionário'}
        confirmLabel={confirm?.kind === 'reset' ? 'Gerar nova senha' : 'Desconectar'} danger={confirm?.kind === 'disconnect'}
        message={confirm?.kind === 'reset'
          ? <>Uma senha temporária será gerada para <b className="text-text">{confirm.member.name}</b>, e todas as sessões dela serão encerradas.</>
          : <>Todas as sessões abertas de <b className="text-text">{confirm?.member.name}</b> nesta empresa serão encerradas. A pessoa pode entrar de novo com a senha.</>}
      />
      <Modal open={!!secret} onClose={() => setSecret(null)} title="Senha temporária" footer={<Button onClick={() => setSecret(null)}>Pronto</Button>}>
        {secret && <SecretReveal label={`Senha de ${secret.name}`} value={secret.password} />}
      </Modal>
    </Card>
  );
}

function InvitesList({ onLink }: { onLink: (v: { email: string; url: string; emailSent: boolean }) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const invites = useQuery({ queryKey: ['team-invites'], queryFn: () => api.get<{ invites: Invite[] }>('/api/team/invites') });
  const resend = useMutation({
    mutationFn: (inv: Invite) => api.post<{ inviteUrl: string; emailSent: boolean }>(`/api/team/invites/${inv.id}/resend`),
    onSuccess: (data, inv) => {
      void qc.invalidateQueries({ queryKey: ['team-invites'] });
      onLink({ email: inv.email, url: data.inviteUrl, emailSent: data.emailSent });
    },
    onError: e => toast('error', errorMessage(e)),
  });
  const cancel = useMutation({
    mutationFn: (inv: Invite) => api.del(`/api/team/invites/${inv.id}`),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['team-invites'] }); toast('success', 'Convite cancelado.'); },
    onError: e => toast('error', errorMessage(e)),
  });
  const pending = invites.data?.invites.filter(i => i.status === 'pending') ?? [];
  if (!pending.length) return null;
  return (
    <div className="border-t border-border">
      <p className="px-5 pt-4 pb-1 text-xs font-medium uppercase tracking-wide text-muted">Convites pendentes</p>
      <ul className="divide-y divide-border">
        {pending.map(i => (
          <li key={i.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
            <span className="flex size-9 items-center justify-center rounded-full bg-surface-2 text-muted"><Mail className="size-4" /></span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-text">{i.name || i.email}</p>
              <p className="truncate text-xs text-muted">{i.name ? `${i.email} · ` : ''}{i.role_name} · enviado {fmtRelative(i.last_sent_at)}</p>
            </div>
            <Badge tone="warning">aguardando</Badge>
            <div className="flex gap-1">
              <Button size="sm" variant="ghost" title="Reenviar convite" loading={resend.isPending && resend.variables?.id === i.id} onClick={() => resend.mutate(i)}><RotateCw className="size-4" /></Button>
              <Button size="sm" variant="ghost" title="Cancelar convite" loading={cancel.isPending && cancel.variables?.id === i.id} onClick={() => cancel.mutate(i)}><X className="size-4" /></Button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function AddMemberModal({ open, onClose, onCreated, onInvited }: {
  open: boolean; onClose: () => void; onCreated: (name: string, password?: string) => void;
  onInvited: (v: { email: string; url: string; emailSent: boolean }) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const roles = useRoles();
  const [mode, setMode] = useState<'invite' | 'password'>('invite');
  const [form, setForm] = useState({ name: '', email: '', roleId: '' });
  const roleId = form.roleId || roles.data?.roles.find(r => r.key === 'attendant')?.id;
  const create = useMutation({
    mutationFn: async () => mode === 'invite'
      ? { invite: await api.post<{ inviteUrl: string; emailSent: boolean }>('/api/team/invites', { email: form.email, name: form.name || undefined, roleId }) }
      : { member: await api.post<{ temporaryPassword?: string; existingAccount: boolean }>('/api/team/members', { ...form, roleId }) },
    onSuccess: r => {
      void qc.invalidateQueries({ queryKey: ['team-members'] });
      void qc.invalidateQueries({ queryKey: ['team-invites'] });
      if (r.invite) onInvited({ email: form.email, url: r.invite.inviteUrl, emailSent: r.invite.emailSent });
      else if (r.member) {
        toast('success', r.member.existingAccount ? 'Pessoa adicionada. Ela já tinha conta e entra com a senha que já usa.' : 'Funcionário adicionado.');
        onCreated(form.name, r.member.temporaryPassword);
      }
      setForm({ name: '', email: '', roleId: '' });
      onClose();
    },
    onError: e => toast('error', errorMessage(e)),
  });
  const canSubmit = !!form.email && (mode === 'invite' || !!form.name);
  return (
    <Modal open={open} onClose={onClose} title="Adicionar funcionário"
      description={mode === 'invite' ? 'A pessoa recebe um link por e-mail, cria a própria senha e já entra com o papel escolhido.' : 'Uma senha temporária será gerada. A pessoa cria a própria senha no primeiro acesso.'}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={create.isPending} onClick={() => create.mutate()} disabled={!canSubmit}>{mode === 'invite' ? 'Enviar convite' : 'Adicionar'}</Button></>}>
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-1 rounded-lg bg-surface-2 p-1 text-sm" role="tablist">
          {(['invite', 'password'] as const).map(m => (
            <button key={m} type="button" role="tab" aria-selected={mode === m} onClick={() => setMode(m)}
              className={cx('rounded-md px-3 py-1.5 font-medium cursor-pointer', mode === m ? 'bg-surface text-text shadow-sm' : 'text-muted hover:text-text')}>
              {m === 'invite' ? 'Convidar por e-mail' : 'Senha temporária'}
            </button>
          ))}
        </div>
        <Field label="E-mail">{id => <Input id={id} type="email" value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} />}</Field>
        <Field label={mode === 'invite' ? 'Nome (opcional)' : 'Nome'}>{id => <Input id={id} value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />}</Field>
        <Field label="Papel" hint="Você só pode dar acessos que você também tem.">{id => (
          <Select id={id} value={roleId || ''} onChange={e => setForm(f => ({ ...f, roleId: e.target.value }))}>
            {roles.data?.roles.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
          </Select>
        )}</Field>
      </div>
    </Modal>
  );
}

function EditMemberModal({ member, onClose }: { member: Member; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { me, reload } = useAuth();
  const roles = useRoles();
  const [roleId, setRoleId] = useState(member.role_id);
  const [active, setActive] = useState(member.status === 'active');
  const [extra, setExtra] = useState<Set<Permission>>(new Set(member.extra_permissions));
  const [revoked, setRevoked] = useState<Set<Permission>>(new Set(member.revoked_permissions));
  const role = roles.data?.roles.find(r => r.id === roleId);
  const isAdminRole = role?.key === 'admin';
  const isSelf = member.user_id === me?.user.id;

  const save = useMutation({
    mutationFn: () => api.patch(`/api/team/members/${member.id}`, {
      roleId, status: active ? 'active' : 'disabled',
      extraPermissions: [...extra].filter(p => !role?.permissions.includes(p)),
      revokedPermissions: [...revoked].filter(p => role?.permissions.includes(p)),
    }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['team-members'] }); if (isSelf) void reload(); toast('success', 'Alterações salvas.'); onClose(); },
    onError: e => toast('error', errorMessage(e)),
  });

  const effective = (p: Permission) => isAdminRole || (role?.permissions.includes(p) ? !revoked.has(p) : extra.has(p));
  const toggle = (p: Permission, on: boolean) => {
    if (role?.permissions.includes(p)) setRevoked(s => { const n = new Set(s); on ? n.delete(p) : n.add(p); return n; });
    else setExtra(s => { const n = new Set(s); on ? n.add(p) : n.delete(p); return n; });
  };

  return (
    <Modal open onClose={onClose} size="lg" title={member.name} description={member.email}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} onClick={() => save.mutate()}>Salvar</Button></>}>
      <div className="space-y-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Papel">{id => (
            <Select id={id} value={roleId} disabled={member.is_owner} onChange={e => setRoleId(e.target.value)}>
              {roles.data?.roles.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
            </Select>
          )}</Field>
          <div className="space-y-1.5">
            <span className="block text-[13px] font-medium text-text">Acesso</span>
            <Checkbox checked={active} disabled={isSelf || member.is_owner} onChange={setActive} label="Acesso ativo" description={isSelf ? 'Você não pode desativar o próprio acesso.' : 'Desativar encerra as sessões na hora.'} />
          </div>
        </div>
        <div>
          <p className="text-[13px] font-medium text-text">Permissões</p>
          <p className="mb-3 text-xs text-muted">{isAdminRole ? 'Administradores têm todas as permissões.' : 'Marcadas pelo papel; ajuste aqui só para esta pessoa.'}</p>
          <div className="grid gap-4 sm:grid-cols-2">
            {PERMISSION_GROUPS.map(g => (
              <div key={g.label} className="rounded-lg border border-border p-3">
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">{g.label}</p>
                <div className="space-y-2">
                  {g.items.map(p => {
                    const fromRole = role?.permissions.includes(p);
                    const changed = fromRole ? revoked.has(p) : extra.has(p);
                    return <Checkbox key={p} checked={effective(p)} disabled={isAdminRole} onChange={v => toggle(p, v)} label={PERMISSIONS[p] + (changed && !isAdminRole ? ' •' : '')} />;
                  })}
                </div>
              </div>
            ))}
          </div>
          <p className="mt-2 text-xs text-muted">• = diferente do padrão do papel.</p>
        </div>
      </div>
    </Modal>
  );
}

// ================================================================= papéis
function RolesTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const roles = useRoles();
  const [editing, setEditing] = useState<Role | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Role | null>(null);
  const del = useMutation({
    mutationFn: (r: Role) => api.del(`/api/team/roles/${r.id}`),
    onSuccess: () => { setDeleting(null); void qc.invalidateQueries({ queryKey: ['roles'] }); toast('success', 'Papel excluído.'); },
    onError: e => { setDeleting(null); toast('error', errorMessage(e)); },
  });
  if (roles.isLoading) return <LoadingBlock />;
  if (roles.error) return <ErrorBlock error={roles.error} onRetry={() => void roles.refetch()} />;
  return (
    <>
      <div className="mb-4 flex justify-end"><Button size="sm" icon={<Plus className="size-4" />} onClick={() => setEditing('new')}>Novo papel</Button></div>
      <div className="grid gap-3 md:grid-cols-2">
        {roles.data!.roles.map(r => (
          <Card key={r.id} className="p-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="flex items-center gap-2 font-medium text-text">{r.name}{r.is_system && <Badge>padrão</Badge>}</p>
                <p className="mt-0.5 text-xs text-muted">{r.members} pessoa(s) · {r.key === 'admin' ? 'todas as permissões' : `${r.permissions.length} permissão(ões)`}</p>
              </div>
              <div className="flex gap-1">
                <Button size="sm" variant="ghost" title="Editar" onClick={() => setEditing(r)}><Pencil className="size-4" /></Button>
                {!r.is_system && <Button size="sm" variant="ghost" title="Excluir" onClick={() => setDeleting(r)}><Trash2 className="size-4" /></Button>}
              </div>
            </div>
            {r.description && <p className="mt-2 text-[13px] text-muted">{r.description}</p>}
          </Card>
        ))}
      </div>
      {editing && <RoleModal role={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      <ConfirmDialog open={!!deleting} onClose={() => setDeleting(null)} danger confirmLabel="Excluir" loading={del.isPending}
        onConfirm={() => deleting && del.mutate(deleting)} title="Excluir papel" message={<>Excluir o papel <b className="text-text">{deleting?.name}</b>?</>} />
    </>
  );
}

function RoleModal({ role, onClose }: { role: Role | null; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { reload } = useAuth();
  const [name, setName] = useState(role?.name ?? '');
  const [description, setDescription] = useState(role?.description ?? '');
  const [perms, setPerms] = useState<Set<Permission>>(new Set(role?.permissions ?? ['conversations.view']));
  const locked = role?.key === 'admin';
  const save = useMutation({
    mutationFn: () => role
      ? api.patch(`/api/team/roles/${role.id}`, locked ? { name, description } : { name, description, permissions: [...perms] })
      : api.post('/api/team/roles', { name, description, permissions: [...perms] }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['roles'] }); void reload(); toast('success', 'Papel salvo.'); onClose(); },
    onError: e => toast('error', errorMessage(e)),
  });
  return (
    <Modal open onClose={onClose} size="lg" title={role ? `Editar papel: ${role.name}` : 'Novo papel'}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} disabled={name.trim().length < 2} onClick={() => save.mutate()}>Salvar</Button></>}>
      <div className="space-y-4">
        <Field label="Nome">{id => <Input id={id} value={name} onChange={e => setName(e.target.value)} />}</Field>
        <Field label="Descrição">{id => <Textarea id={id} rows={2} value={description} onChange={e => setDescription(e.target.value)} />}</Field>
        {locked && <p className="text-xs text-muted">As permissões do Administrador não podem ser alteradas.</p>}
        <div className="grid gap-4 sm:grid-cols-2">
          {PERMISSION_GROUPS.map(g => (
            <div key={g.label} className="rounded-lg border border-border p-3">
              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">{g.label}</p>
              <div className="space-y-2">
                {g.items.map(p => (
                  <Checkbox key={p} disabled={locked} checked={locked || perms.has(p)} label={PERMISSIONS[p]}
                    onChange={v => setPerms(s => { const n = new Set(s); v ? n.add(p) : n.delete(p); return n; })} />
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </Modal>
  );
}
