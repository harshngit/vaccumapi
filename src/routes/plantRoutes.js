// ============================================================
// src/routes/plantRoutes.js
// ============================================================

const express = require('express');
const router  = express.Router();
const {
  getPlants,
  createPlant,
  updatePlant,
  deletePlant,
} = require('../controllers/plantController');
const { protect, authorize } = require('../middleware/authMiddleware');

/**
 * @swagger
 * /api/plants:
 *   get:
 *     summary: List client plants
 *     tags: [Plants]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: client_id
 *         schema: { type: integer }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *     responses:
 *       200: { description: List of plants }
 */
router.get('/', protect, getPlants);

/**
 * @swagger
 * /api/plants:
 *   post:
 *     summary: Add a plant to a client
 *     tags: [Plants]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [client_id, plant_name, location, contact_person]
 *             properties:
 *               client_id:      { type: integer, example: 5 }
 *               plant_name:     { type: string,  example: Pune Plant }
 *               location:       { type: string,  example: "Plot 12, MIDC Chakan, Pune" }
 *               region:         { type: string,  example: Pune }
 *               contact_person: { type: string,  example: Rahul Patil }
 *               contact_phone:  { type: string,  example: "9876543210" }
 *               contact_email:  { type: string,  example: rahul@client.com }
 *     responses:
 *       201: { description: Plant created }
 */
router.post('/', protect, authorize('admin', 'manager', 'engineer'), createPlant);

/**
 * @swagger
 * /api/plants/{id}:
 *   put:
 *     summary: Update a plant (location / contact changes flow to visits not yet started)
 *     tags: [Plants]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       200: { description: Plant updated }
 */
router.put('/:id', protect, authorize('admin', 'manager', 'engineer'), updatePlant);

/**
 * @swagger
 * /api/plants/{id}:
 *   delete:
 *     summary: Delete a plant (blocked while an AMC uses it)
 *     tags: [Plants]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       200: { description: Plant deleted }
 */
router.delete('/:id', protect, authorize('admin', 'manager'), deletePlant);

module.exports = router;
