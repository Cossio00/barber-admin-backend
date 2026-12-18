import { Router } from 'express';
import { getClient, createClient, deleteClient } from './Controller/Client';
import { getCategory, createCategory, updateCategory, deleteCategory, saveMyCategories, updateCategorySettings } from './Controller/Category';
import { getService, getServices, getServicesAgenda, createService, updateService, updateServiceStatus, deleteService } from './Controller/Service';
import { getClosures, getClosureDetails, getClosureOverview, createClosure } from './Controller/Closure';
import { register, login } from './Controller/Auth';
import { authenticateToken, isOwner } from './Middleware/auth';
import { tenantMiddleware } from './Middleware/tenant';
import { loginLimit, publicBookingLimit, registerLimit } from './Middleware/rateLimit';
import { subscriptionGuard, subscriptionGuardAllowReadOnly } from './Middleware/subscription';
import { createBarber, deactivateBarber, listBarbers, reactivateBarber, updateBarber } from './Controller/User';
import { createException, deleteException, getEffectiveDay, getWeeklySchedule, listExceptions, updateWeeklySchedule } from './Controller/Schedule';
import { cancel, cancelPreview, changePlan, changePlanPreview, checkout, getInvoices, getPlans, getSubscription, reactivate } from './Controller/Subscription';
import { getBillingHealth } from './Controller/Health';
import { asaasWebhook } from './Controller/AsaasWebhook';
import { getPaymentMethod, updatePaymentMethod } from './Controller/PaymentMethod';
import { createPublicAppointment, getPublicAvailability, getPublicBarber, getPublicBarbershop } from './Controller/PublicSchedule';

const router = Router();

// ====================== AUTH (públicas) ======================
router.post('/register', registerLimit, async (req, res) => await register(req, res));
router.post('/login', loginLimit, async (req, res) => await login(req, res));

// ====================== AUTO AGENDAMENTO (públicas) ======================


router.get ('/public/:slug',                    async (req, res) => await getPublicBarbershop(req, res));      
router.get ('/public/:slug/barbers/:barberId',  async (req, res) => await getPublicBarber(req, res));          
router.get ('/public/:slug/availability',       async (req, res) => await getPublicAvailability(req, res));    
router.post('/public/:slug/appointments', publicBookingLimit, async (req, res) => await createPublicAppointment(req, res));

// ====================== WEBHOOK DO ASAAS (pública; autenticada pelo header asaas-access-token) ======================
router.post('/webhooks/asaas', async (req, res) => await asaasWebhook(req, res));

// ====================== MONITOR (pública; autenticada pelo header x-monitor-token) ======================
router.get('/health/billing', async (req, res) => await getBillingHealth(req, res));

// ====================== ASSINATURA (sem subscriptionGuard: precisam funcionar em somente leitura) ======================
router.get('/plans',        authenticateToken, tenantMiddleware, async (req, res) => await getPlans(req, res));
router.get('/subscription', authenticateToken, tenantMiddleware, async (req, res) => await getSubscription(req, res));
router.post('/subscription/checkout', authenticateToken, tenantMiddleware, isOwner, async (req, res) => await checkout(req, res));
router.get('/subscription/cancel-preview', authenticateToken, tenantMiddleware, isOwner, async (req, res) => await cancelPreview(req, res));
router.post('/subscription/cancel', authenticateToken, tenantMiddleware, isOwner, async (req, res) => await cancel(req, res));
router.post('/subscription/reactivate', authenticateToken, tenantMiddleware, isOwner, async (req, res) => await reactivate(req, res));
router.get('/subscription/change-plan-preview', authenticateToken, tenantMiddleware, isOwner, async (req, res) => await changePlanPreview(req, res));
router.post('/subscription/change-plan', authenticateToken, tenantMiddleware, isOwner, async (req, res) => await changePlan(req, res));
router.get('/subscription/invoices', authenticateToken, tenantMiddleware, isOwner, async (req, res) => await getInvoices(req, res));
router.get('/billing/payment-method', authenticateToken, tenantMiddleware, isOwner, async (req, res) => await getPaymentMethod(req, res));
router.put('/billing/payment-method', authenticateToken, tenantMiddleware, isOwner, async (req, res) => await updatePaymentMethod(req, res));

// SCHEDULING
router.get   ('/schedule/weekly',         authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await getWeeklySchedule(req, res));
router.put   ('/schedule/weekly',         authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await updateWeeklySchedule(req, res));
router.get   ('/schedule/day',            authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await getEffectiveDay(req, res));
router.get   ('/schedule/exceptions',     authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await listExceptions(req, res));
router.post  ('/schedule/exceptions',     authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await createException(req, res));
router.delete('/schedule/exceptions/:id', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await deleteException(req, res));


// ====================== BARBER ======================
router.post('/barber', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await createBarber(req, res));
router.get('/barber', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await listBarbers(req, res));
router.put('/barber/:id', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await updateBarber(req, res));
router.patch('/barber/:id/deactivate', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await deactivateBarber(req, res));
router.patch('/barber/:id/reactivate', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await reactivateBarber(req, res));

// ====================== CLIENT ======================
router.get('/client', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await getClient(req, res));
router.post('/client', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await createClient(req, res));
//router.put('/client/:id', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await updateClient(req, res));
router.delete('/client/:id', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await deleteClient(req, res));

// ====================== CATEGORY ======================
router.get('/category', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await getCategory(req, res));
router.put('/category/me', authenticateToken, tenantMiddleware, async (req, res) => await saveMyCategories(req,res));
router.put('/category/settings', authenticateToken, tenantMiddleware, isOwner, async (req, res) => await updateCategorySettings(req,res));

router.post('/category', authenticateToken, tenantMiddleware, subscriptionGuard, isOwner, async (req, res) => await createCategory(req, res));
router.put('/category/:id', authenticateToken, tenantMiddleware, subscriptionGuard, isOwner, async (req, res) => await updateCategory(req, res));
router.delete('/category/:id', authenticateToken, tenantMiddleware, subscriptionGuard, isOwner, async (req, res) => await deleteCategory(req, res));

// ====================== ADMIN ======================

router.get('/barbers', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => {});    //Obter lista de barbeiros
router.post('/barbers', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => {});   //Cadastrar barbeiro
router.put('/barbers/:id', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => {});    //Atualizar barbeiro

// ====================== SERVICE ======================
router.get('/service-agenda/:id', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await getService(req, res));
// ?date=AAAA-MM-DD: agenda do dia do usuário logado; sem data, todos os serviços da barbearia (card 14: leitura por GET).
router.get('/service-agenda', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) =>
  req.query.date !== undefined ? await getServicesAgenda(req, res) : await getServices(req, res));
router.post('/service', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await createService(req, res));
router.put('/service/:id', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await updateService(req, res));
router.put('/service-status/:id', authenticateToken, tenantMiddleware, subscriptionGuardAllowReadOnly, async (req, res) => await updateServiceStatus(req, res));
router.delete('/service/:id', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await deleteService(req, res));

// ====================== CLOSURE ======================
router.get('/closure', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await getClosures(req, res));
router.get('/closure-details/:id', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await getClosureDetails(req, res));
router.get('/closure-overview/:id', authenticateToken, tenantMiddleware, subscriptionGuard, async (req, res) => await getClosureOverview(req, res));
router.post('/closure', authenticateToken, tenantMiddleware, subscriptionGuardAllowReadOnly, async (req, res) => await createClosure(req, res));

export default router;