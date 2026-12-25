import express from "express";
import * as stock from "../controllers/stockController.js";
import * as till from "../controllers/tillController.js";
import { allow } from "../middleware/auth.js";
import { validateObjectId } from "../middleware/validate.js";

export const purchasingRouter = express.Router();
purchasingRouter.use(allow("purchasing"));
purchasingRouter.route("/suppliers").get(stock.listSuppliers).post(stock.createSupplier);
purchasingRouter.put("/suppliers/:id", validateObjectId("id"), stock.updateSupplier);
purchasingRouter.route("/orders").get(stock.listPurchases).post(stock.createPurchase);
purchasingRouter.route("/orders/:number").get(stock.readPurchaseOrder).put(stock.updatePurchase);
purchasingRouter.post("/orders/:number/status", stock.movePurchase);
purchasingRouter.post("/orders/:number/receive", stock.receiveGoods);

export const inventoryRouter = express.Router();
inventoryRouter.route("/adjustments").all(allow("inventory")).get(stock.listAdjustments).post(stock.createAdjustment);
inventoryRouter.post("/adjustments/:number/approve", allow("inventory.approve"), stock.decideAdjustment(true));
inventoryRouter.post("/adjustments/:number/reject", allow("inventory.approve"), stock.decideAdjustment(false));
inventoryRouter.get("/serials", allow("orders.read"), stock.listSerials);
inventoryRouter.post("/orders/:orderId/serials", allow("orders"), stock.assignSerials);
inventoryRouter.get("/valuation", allow("purchasing"), stock.valuation);
inventoryRouter.post("/barcodes/:productId", allow("inventory"), stock.giveBarcode);

export const tillRouter = express.Router();
tillRouter.use(allow("pos"));
tillRouter.get("/session", till.currentSession);
tillRouter.post("/session/open", till.openSession);
tillRouter.post("/session/cash", till.moveCash);
tillRouter.post("/session/close", till.closeSession);
tillRouter.get("/sales", till.recentSales);
tillRouter.route("/receipt").get(till.readReceipt).put(allow("pos.manage"), till.saveReceipt);
tillRouter.get("/sessions", allow("pos.manage"), till.listSessions);
tillRouter.post("/sessions/:id/close", allow("pos.manage"), validateObjectId("id"), till.closeSession);
tillRouter.get("/report", allow("pos.manage"), till.report);
