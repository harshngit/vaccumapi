// ============================================================
// src/app.js
// ============================================================

const express     = require('express');
const cors        = require('cors');
const path        = require('path');
const fs          = require('fs');
const swaggerUi   = require('swagger-ui-express');
const swaggerSpec  = require('./config/swagger');
const { sendError } = require('./utils/AppError');
const ERROR_CODES   = require('./utils/errorCodes');

const authRoutes            = require('./routes/authRoutes');
const userRoutes            = require('./routes/userRoutes');
const technicianRoutes      = require('./routes/technicianRoutes');
const clientRoutes          = require('./routes/clientRoutes');
const jobRoutes             = require('./routes/jobRoutes');
const reportRoutes          = require('./routes/reportRoutes');
const amcRoutes             = require('./routes/amcRoutes');
const emailRoutes           = require('./routes/emailRoutes');
const uploadRoutes          = require('./routes/uploadRoutes');
const dashboardRoutes       = require('./routes/dashboardRoutes');
const notificationRoutes    = require('./routes/notificationRoutes');
const activityRoutes        = require('./routes/activityRoutes');
const myDataRoutes          = require('./routes/myDataRoutes');
const dataRoutes            = require('./routes/dataRoutes');
const erpRoutes             = require('./routes/erpRoutes');
const attendanceRoutes      = require('./routes/attendanceRoutes'); // ✅ NEW
const whatsappRoutes        = require('./routes/whatsappRoutes');
const plantRoutes           = require('./routes/plantRoutes');

const app = express();

// ─── Core Middleware ─────────────────────────────────────────
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ─── Serve uploaded files as static assets ───────────────────
const uploadsDir = path.join(process.cwd(), 'uploads');
// Ensure uploads directory exists
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
  console.log('📂 Created uploads directory:', uploadsDir);
} else {
  console.log('📂 Uploads directory exists:', uploadsDir);
}
// Custom middleware to check file existence and serve
app.use('/uploads', (req, res, next) => {
  const filePath = path.join(uploadsDir, req.path);
  // Check if file exists
  fs.access(filePath, fs.constants.F_OK, (err) => {
    if (err) {
      // File doesn't exist, send 404
      return sendError(res, 404, ERROR_CODES.ROUTE_NOT_FOUND, `File not found: ${req.path}`);
    }
    // File exists, let express.static handle it
    next();
  });
}, express.static(uploadsDir, {
  setHeaders: (res, path) => {
    // Set correct Content-Type for PDFs
    if (path.endsWith('.pdf')) {
      res.setHeader('Content-Type', 'application/pdf');
    }
  }
}));

// ─── Swagger Docs ────────────────────────────────────────────
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
  explorer: true,
  customSiteTitle: 'VDTI Service Hub API Docs',
}));

// ─── Routes ──────────────────────────────────────────────────
app.use('/api/auth',             authRoutes);
app.use('/api/users',            userRoutes);
app.use('/api/technicians',      technicianRoutes);
app.use('/api/clients',          clientRoutes);
app.use('/api/jobs',             jobRoutes);
app.use('/api/reports',          reportRoutes);
app.use('/api/amc',              amcRoutes);
app.use('/api/email-settings',   emailRoutes);
app.use('/api/upload',           uploadRoutes);
app.use('/api/dashboard',        dashboardRoutes);
app.use('/api/notifications',    notificationRoutes);
app.use('/api/activity',         activityRoutes);
app.use('/api/my-data',          myDataRoutes);
app.use('/api/data',             dataRoutes);
app.use('/api/erp',              erpRoutes);
app.use('/api/attendance',       attendanceRoutes); // ✅ NEW
app.use('/api/whatsapp',         whatsappRoutes);
app.use('/api/plants',           plantRoutes);

// ─── Health Check ────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.status(200).json({
    success:   true,
    message:   'VDTI Service Hub API is running',
    timestamp: new Date(),
  });
});

// ─── 404 Handler ─────────────────────────────────────────────
app.use((req, res) => {
  return sendError(res, 404, ERROR_CODES.ROUTE_NOT_FOUND,
    `The route ${req.method} ${req.originalUrl} does not exist.`);
});

// ─── Global Error Handler ─────────────────────────────────────
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err.stack);
  if (err.isOperational) {
    return sendError(res, err.statusCode, err.errorCode, err.message, err.details);
  }
  return sendError(res, 500, ERROR_CODES.INTERNAL_SERVER_ERROR,
    'Something went wrong on our end. Please try again later.');
});

module.exports = app;