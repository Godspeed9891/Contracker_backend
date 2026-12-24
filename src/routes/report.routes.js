const express = require('express');
const { authRequired } = require('../middleware/auth');
const c = require('../controllers/report.controller');

const router = express.Router();
router.post('/', authRequired, c.submit);

module.exports = router;