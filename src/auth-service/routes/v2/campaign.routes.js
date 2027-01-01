const express = require("express");
const CampaignController = require("@controllers/campaign.controller");
const campaignValidations = require("@validators/campaign.validators");
const { enhancedJWTAuth } = require("@middleware/passport");
const { requireCampaignOwner } = require("@middleware/user-access");
const { validate, headers, pagination } = require("@validators/common");

const router = express.Router();

router.use(headers);
// Create Campaign
router.post(
  "/create",
  campaignValidations.create,
  enhancedJWTAuth,
  CampaignController.createCampaign
);

// List Campaigns
router.get(
  "/list",
  campaignValidations.list,
  enhancedJWTAuth,
  pagination(20, 100), // Apply pagination here
  CampaignController.listCampaigns
);

// Get Campaign Statistics — must be before /:id to avoid being swallowed
router.get(
  "/stats",
  campaignValidations.tenantOperation,
  enhancedJWTAuth,
  CampaignController.getCampaignStats
);

// Generate Campaign Report — must be before /:id
router.get(
  "/reports/campaign-report",
  campaignValidations.tenantOperation,
  enhancedJWTAuth,
  CampaignController.generateCampaignReport
);

// Get Single Campaign
router.get(
  "/:id",
  campaignValidations.idOperation,
  enhancedJWTAuth,
  CampaignController.getCampaign
);

// Update Campaign
router.patch(
  "/:id/update",
  campaignValidations.update,
  enhancedJWTAuth,
  requireCampaignOwner(),
  CampaignController.updateCampaign
);

// Delete Campaign
router.delete(
  "/:id/delete",
  campaignValidations.idOperation,
  enhancedJWTAuth,
  requireCampaignOwner(),
  CampaignController.deleteCampaign
);

// Create Campaign Update
router.post(
  "/:id/updates",
  campaignValidations.createUpdate,
  enhancedJWTAuth,
  requireCampaignOwner(),
  CampaignController.createCampaignUpdate
);

// Get Campaign Updates
router.get(
  "/:id/updates",
  campaignValidations.idOperation,
  enhancedJWTAuth,
  pagination(), // Apply pagination here
  CampaignController.getCampaignUpdates
);

// Toggle Campaign Status
router.patch(
  "/:id/toggle-status",
  campaignValidations.idOperation,
  enhancedJWTAuth,
  requireCampaignOwner(),
  CampaignController.toggleCampaignStatus
);

// Get Campaign Donations
router.get(
  "/:id/donations",
  campaignValidations.idOperation,
  enhancedJWTAuth,
  pagination(), // Apply pagination here
  CampaignController.getCampaignDonations
);

module.exports = router;
