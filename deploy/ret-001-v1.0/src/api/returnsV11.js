'use strict';
const { RETURN_STATUS_VALUES } = require('../contracts/returnDomainContract');
const { sendJson, sendError } = require('../server/httpAdapter');

const queues = new Map([
  ['WAIT_INSPECTION', 'WAREHOUSE'],
  ['REVIEW', 'CUSTOMER_SERVICE'],
  ['RECONCILE', 'RECONCILER'],
]);
const reasons = {
  DAMAGED: '商品损坏', UNWANTED: '不想要了', NO_LONGER_NEEDED: '不想要了',
  QUALITY_ISSUE: '质量问题', WRONG_ITEM: '发错货', OTHER: '其他',
  NOT_SIGNED: '未签收', PRODUCT_NOT_RETURNABLE: '商品不可退',
  BEFORE_SIGNATURE: '申请早于签收', OUT_OF_WINDOW: '超过退货期限',
};
const actions = {
  CHECKING: '等待资格审核', WAIT_INSPECTION: '等待仓库验货', REVIEW: '等待客服裁决',
  APPROVED: '等待提交退款', REFUNDING: '等待渠道确认', RECONCILE: '等待人工核对',
  REFUNDED: '无需操作', REJECTED: '核对下方原因',
};

function description(rec) {
  if (rec.status === 'REJECTED') {
    return rec.decisionReason || reasons[rec.eligibilityReasonCode] || '已拒绝';
  }
  return reasons[rec.reasonCode] || null;
}

function detail(rec) {
  return {
    status: rec.status, version: rec.version, amountFen: rec.amountFen,
    updatedAt: new Date(rec.updatedAt ?? rec.submittedAt).getTime(),
    nextAction: actions[rec.status], reason: description(rec),
  };
}

// Never return raw notes, provider references or the refund instruction.
async function listReturns({ session, status, store, inspectionMeta, res }) {
  if (!session) return sendError(res, 401);
  if (!RETURN_STATUS_VALUES.includes(status)) return sendError(res, 400);
  const buyer = session.roles.includes('BUYER');
  if (!buyer && !session.roles.includes(queues.get(status))) return sendError(res, 403);
  const items = (await store.listReturnsByStatus(status))
    .filter(r => !buyer || r.buyerId === session.userId)
    .map(r => {
      const line = store.base.orderLines.get(r.orderLineId);
      const evidence = inspectionMeta.get(r.returnId)?.evidenceRef || line?.evidenceRef;
      const evidenceRef = !evidence ? null : /^E\d{3,8}$/.test(evidence) ? evidence : '***';
      return {
        ...detail(r), returnId: r.returnId, orderLineId: r.orderLineId,
        evidenceRef, inspectionResult: r.inspectionResult ?? null,
      };
    });
  items.sort((a, b) => b.updatedAt - a.updatedAt || a.returnId.localeCompare(b.returnId, 'en'));
  return sendJson(res, 200, { items });
}

module.exports = { detail, listReturns };
