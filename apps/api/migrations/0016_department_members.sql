-- "Responsável" e "Membros" viraram uma coisa só: quem era responsável passa a ser membro.
-- A coluna manager_user_id fica sem uso (não é removida para permitir voltar a versão anterior).
-- O RLS vale até para o dono das tabelas: sem suspender o FORCE, o SELECT não enxergaria nenhuma linha.
ALTER TABLE departments NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;
ALTER TABLE department_members NO FORCE ROW LEVEL SECURITY;
INSERT INTO department_members (department_id, user_id, tenant_id)
SELECT d.id, d.manager_user_id, d.tenant_id
  FROM departments d JOIN memberships m ON m.tenant_id = d.tenant_id AND m.user_id = d.manager_user_id AND m.status = 'active'
ON CONFLICT DO NOTHING;
ALTER TABLE departments FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE department_members FORCE ROW LEVEL SECURITY;
