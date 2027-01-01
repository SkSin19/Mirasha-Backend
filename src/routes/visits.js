import { Router } from "express";
import { isAdminEmail } from "../auth.js";
import { perVisitor } from "../limits.js";
import { countVisit } from "../visits.js";

const router = Router();

// The website tells us here what is opened. It always gets the same empty answer.
router.post("/visit", perVisitor(240, 10), (req, res) => {
  if (!(req.user && isAdminEmail(req.user.email))) countVisit(req.body, req.get("user-agent"));
  res.status(204).end();
});

export default router;
