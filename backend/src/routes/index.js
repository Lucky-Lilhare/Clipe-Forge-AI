import { Router } from 'express';
import healthRoutes from './healthRoutes.js';
import clipRoutes from './clipRoutes.js';
import { getReadinessStatus } from '../controllers/healthController.js';

const router = Router();

router.use('/health', healthRoutes);
router.get('/ready', getReadinessStatus);
router.use('/clips', clipRoutes);

export default router;

