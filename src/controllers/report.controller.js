
const { catchAll } = require('../utils/catchAll');
const svc = require('../services/report.service');
const { send } = require('../utils/respond');

const submit = async (req, res) => send(res, await svc.submitReport(req.user, req.body || {}));

module.exports = catchAll({ submit });