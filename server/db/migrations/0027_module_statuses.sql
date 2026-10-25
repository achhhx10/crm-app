-- 0027_module_statuses
--
-- D20/D21 — état final des modules après les décisions :
--   * after_sales : actif (workflow + catalogue décidés) ;
--   * commissions : désactivé à la demande (aucun taux publié).
--
-- `ON CONFLICT` n'écrase pas un état qui aurait déjà été modifié ; on ne
-- réactive jamais les commissions par accident.

UPDATE module_configurations
   SET status = 'active', updated_at = NOW()
 WHERE module = 'after_sales'
   AND status = 'unconfigured';

UPDATE module_configurations
   SET status = 'disabled', updated_at = NOW()
 WHERE module = 'commissions'
   AND status = 'unconfigured';
