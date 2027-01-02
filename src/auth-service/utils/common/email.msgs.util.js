const constants = require("@config/constants");
const {
  logObject,
  logText,
  logElement,
  HttpError,
  extractErrorsFromRequest,
  escapeHtml,
  sanitizeHtml,
} = require("@utils/shared");

const API_SETTINGS_URL = `${constants.NEXUS_BASE_URL}/user/profile?tab=api`;

const processString = (inputString) => {
  const stringWithSpaces = inputString.replace(/[^a-zA-Z0-9]+/g, " ");
  const uppercasedString = stringWithSpaces.toUpperCase();
  return uppercasedString;
};

/**
 * Builds the shared token-identification and security-tip HTML segments used
 * in both token-expiry email templates. Centralises masking, HTML-escaping,
 * date validation, and the security-tip callout so neither template diverges.
 *
 * @param {object} opts
 * @param {string}  opts.token       - Raw or pre-masked token value
 * @param {string}  opts.tokenName   - Human-readable token name (may contain HTML)
 * @param {*}       opts.expires     - Expiry value (Date, ISO string, timestamp, …)
 * @param {boolean} opts.expiredMode - true → past-tense copy; false → future-tense
 * @returns {{ maskedToken: string, tokenLabel: string, expiryLine: string, securityTip: string }}
 */
const buildTokenEmailSegment = ({
  token = "",
  tokenName = "",
  expires = null,
  expiredMode = false,
  daysRemaining = null,
} = {}) => {
  const maskedToken = escapeHtml(
    token && token.length > 12
      ? `${token.slice(0, 8)}...${token.slice(-4)}`
      : token || "N/A",
  );

  const tokenLabel = tokenName
    ? ` (<strong>${escapeHtml(tokenName)}</strong>)`
    : "";

  const daysRemainingText =
    Number.isFinite(daysRemaining) && daysRemaining >= 0
      ? ` in <strong>${daysRemaining} day${daysRemaining === 1 ? "" : "s"}</strong>`
      : "";

  let expiryLine = expiredMode
    ? ""
    : "<p>This token will expire in less than 1 month from today.</p>";
  if (expires !== null && expires !== undefined) {
    const expiryDate = new Date(expires);
    if (!isNaN(expiryDate.getTime())) {
      expiryLine = expiredMode
        ? `<p>This token expired on <strong>${expiryDate.toDateString()}</strong>.</p>`
        : `<p>This token will expire${daysRemainingText} — on <strong>${expiryDate.toDateString()}</strong>.</p>`;
    }
  }

  const securityTip = `<p style="margin-top:16px; padding:12px; background:#F0F4FF; border-left:4px solid #4A6CF7; border-radius:4px;"><strong>Security tip:</strong> You can now require your client secret on every API request for an extra layer of protection. Once enabled, requests using your token must also include your client secret via the <code>X-Client-Secret</code> header. Enable this in <a href="${API_SETTINGS_URL}">your API settings</a> in AirQo Nexus.</p>`;

  return { maskedToken, tokenLabel, expiryLine, securityTip };
};

const EMAIL_RISK_LABELS = {
  listed_domain: "a known disposable email provider",
  receive_only_domain:
    "a domain that never sends email, typical of automated inboxes",
};

// Facts that help an admin judge an API client activation request. Each line
// is left out when its value isn't known.
const activationSignalsBlock = (signals) => {
  if (!signals) return "";
  const lines = [];
  const createdAt = new Date(signals.accountCreatedAt || NaN);
  if (!Number.isNaN(createdAt.getTime())) {
    const days = Math.max(
      0,
      Math.floor((Date.now() - createdAt.getTime()) / 86400000),
    );
    const age = days === 0 ? "today" : `${days} day${days === 1 ? "" : "s"} ago`;
    lines.push(
      `<strong>Account created:</strong> ${createdAt
        .toISOString()
        .slice(0, 10)} (${age})`,
    );
  }
  if (typeof signals.verified === "boolean") {
    const status = !signals.verified
      ? "No"
      : signals.verifiedAtLogin
        ? "Yes, but this type of account can be marked verified at first login, without confirming the email"
        : "Yes";
    lines.push(`<strong>Email verified:</strong> ${status}`);
  }
  if (signals.emailDomain) {
    const risks = (signals.emailRisks || [])
      .map((risk) => EMAIL_RISK_LABELS[risk])
      .filter(Boolean);
    lines.push(
      `<strong>Email domain:</strong> ${escapeHtml(signals.emailDomain)}${
        risks.length ? ` &#9888;&#65039; ${risks.join("; ")}` : ""
      }`,
    );
  }
  return lines.length
    ? `<p>About the requester:</p><ul>${lines
        .map((line) => `<li>${line}</li>`)
        .join("")}</ul>`
    : "";
};

module.exports = {
  confirm: "Email sent, please check your inbox to confirm",
  confirmed: "Your email is confirmed!",
  resend: "Confirmation email resent, maybe check your spam?",
  couldNotFind: "Could not find you!",
  alreadyConfirmed: "Your email was already confirmed",
  recovery_email: ({ token, email, version = 3, slug = "" }) => {
    let PASSWORD_RESET_URL = constants.PWD_RESET;
    let instructions = `Please click on the following link, or paste this into your browser to complete the process within one hour of receiving it: ${PASSWORD_RESET_URL}?token=${token}`;
    if (version && parseInt(version) === 3 && !slug) {
      PASSWORD_RESET_URL = `${constants.NEXUS_BASE_URL}/user/forgotPwd/reset`;
      instructions = `Please click on the following link, or paste this into your browser to complete the process within one hour of receiving it: ${PASSWORD_RESET_URL}?token=${token}`;
    } else if (slug) {
      // Validate and sanitize slug to prevent URL manipulation
      const sanitizedSlug = slug.replace(/[^a-zA-Z0-9\-_]/g, "");
      if (!sanitizedSlug) {
        // Fallback to version-based logic if slug is invalid
        PASSWORD_RESET_URL =
          version && parseInt(version) === 3
            ? `${constants.NEXUS_BASE_URL}/user/forgotPwd/reset`
            : constants.PWD_RESET;
      } else {
        PASSWORD_RESET_URL = `${constants.NEXUS_BASE_URL}/org/${sanitizedSlug}/forgotPwd/reset`;
      }
      instructions = `Please click on the following link, or paste this into your browser to complete the process within one hour of receiving it: ${PASSWORD_RESET_URL}?token=${token}`;
    }
    const content = ` <tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                    You are receiving this because you (or someone else) have requested the reset of the password for your AirQo account.
                                    <br />
                                    <br />
                                    ${instructions}
                                    <br />
                                    <br />
                                    If you are using the AirQo mobile app, you can also reset your password directly within the app.
                                    <br />
                                    <br />
                                    If you did not request this, please ignore this email and your password will remain unchanged.
                                    <br />
                                    <br />
                                </td>
                            </tr>`;
    return constants.EMAIL_BODY({ email, content });
  },
  mobilePasswordReset: ({ token, email }) => {
    const content = `
      <tr>
        <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
          <p>You requested a password reset for your AirQo account associated with ${email}.</p>
          <p>Use this code to finish setting up your new password:</p>
          <h1 style="font-size: 36px; font-weight: bold; margin: 20px 0;">${token}</h1>
          <p>This code will expire in 24 hours.</p>
          <p>If you are using the AirQo mobile app, enter this code directly in the app to reset your password.</p>
        </td>
      </tr>
    `;
    return constants.EMAIL_BODY({ email, content });
  },
  mobileEmailVerification: ({ token, email }) => {
    const content = `
      <tr>
        <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
          <p>Welcome to AirQo!  Thank you for registering.</p>
          <p>Please use the code below to verify your email address (${email}):</p>
          <h1 style="font-size: 36px; font-weight: bold; margin: 20px 0;">${token}</h1>
          <p>This code will expire in 24 hours.</p>
          <p>If you are using the AirQo mobile app, enter this code directly in the app to verify your email.</p>
          <p>If you did not register for an AirQo account, you can safely ignore this email.</p>
        </td>
      </tr>
    `;
    return constants.EMAIL_BODY({ email, content });
  },
  joinEntityRequest: (email, entity_title) => {
    const name = "";
    const content = ` <tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                    Your request to access ${processString(
                                      entity_title,
                                    )} has been received, we shall get back to you as soon as possible.
                                    <br />
                                    <br />
                                    Before utilising the AirQo data, your application record has to undergo the process of approval by the respective
                                    administration.
                                    <br />
                                    Once your application is approved, you will receive a confirmation email.
                                    <br />
                                    <br />
                                    Whether you use the AirQo web platform or the mobile app, you will be able to access the data once your request is approved.
                                    <br />
                                    <br />
                                    Please visit our website to learn more about us. <a href="https://airqo.net/">AirQo</a>
                                    <br />
                                </td>
                            </tr>`;
    return constants.EMAIL_BODY({ email, content, name });
  },
  inquiry: (fullName, email, category) => {
    let content;
    switch (category) {
      case "policy":
        content = `<tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                    <p>Thank you for reaching out and for your interest in AirQo’s work.</p>
                                    <p>We collaborate with policymakers and public institutions to support evidence-based air quality policies and interventions.</p>
                                    <p>Kindly let us know how you would like to engage or partner with us, and our team will follow up.</p>
                                    <p>Alternatively, you may contact our Policy Engagement Officer, Angela Nshimye at <a href="mailto:angela@airqo.net">angela@airqo.net</a> for direct support.</p>
                                </td>
                            </tr>`;
        break;
      case "researchers":
        content = `<tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                    <p>Thank you for your interest in using AirQo data for research.</p>
                                    <p>We provide open air quality data to support research, innovation, and evidence-based decision-making across African cities.</p>
                                    <p>Access data via <a href="https://airqo.net/explore-data">airqo.net - Explore Data</a>, or click <a href="https://airqo.net/explore-data">here</a> to access datasets directly.</p>
                                    <p>For advanced support, collaborations, or custom data needs, contact:</p>
                                    <p>Wabinyai Fidel Raja - Data Scientist: <a href="mailto:raja@airqo.net">raja@airqo.net</a></p>
                                    <p>We are happy to support academic, policy, and applied research initiatives.</p>
                                </td>
                            </tr>`;
        break;
      case "developers":
        content = `<tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                    <p>Thank you for your interest in building with AirQo.</p>
                                    <p><b>Build open-source tools for cleaner air across Africa.</b></p>
                                    <p>Join our open-source community and help build, improve, and maintain tools that power air quality monitoring and decision-making across African cities. Contributions may include frontend or backend development, data platforms, documentation, or developer tooling.</p>
                                    <p>Fill out this <a href="https://docs.google.com/forms/d/e/1FAIpQLSc7xixPoIo65pe6mlbNVB8jM5F4ZKCz87SmQTY412XbsqWrLQ/viewform?usp=dialog">form</a> to get started.</p>
                                </td>
                            </tr>`;
        break;
      case "assistance":
        content = `<tr>
                                   <td
                                       style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">  
                                   <p>Thank you for reaching out for assistance. </p>
                                   <p>Please reach out to our Analytics Team Lead Belinda at belindamarion@airqo.net for further support. </p>
                                   <p>Thank you for choosing AirQo.</p>
                                   </td>
                    </tr>`;
        break;
      default:
        // Partner category
        content = `<tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                    <p>Thank you for your interest in supporting AirQo’s mission.</p>
                                    <p>We work with funders to close air quality data gaps and enable sustainable air quality monitoring and management across African cities.</p>
                                    <p>If you are interested in funding, strategic support, or long-term collaboration, please contact:</p>
                                    <p>Professor Engineer - Project Lead: <a href="mailto:baino@airqo.net">baino@airqo.net</a></p>
                                    <p>Deo Okure - Head of Research & Global Partnerships: <a href="mailto:dokure@airqo.net">dokure@airqo.net</a></p>
                                    <p>We look forward to exploring how your support can accelerate clean air solutions.</p>
                                </td>
                            </tr>`;
        break;
    }
    return constants.EMAIL_BODY({ email, content, name: fullName });
  },
  clientActivationRequest: ({
    name = "",
    email,
    client_id = "",
    clientName = "",
    requestNumber,
  } = {}) => {
    const referenceRow = Number.isInteger(requestNumber)
      ? `<p style="font-size: 14px; color: #6c757d;">Request reference: #${requestNumber}</p>`
      : "";
    const clientLabel = clientName
      ? `<strong>${escapeHtml(clientName)}</strong> (ID: <strong>${escapeHtml(String(client_id))}</strong>)`
      : `<strong>${escapeHtml(String(client_id))}</strong>`;
    const content = `<tr>
    <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>Your request to activate your API client ${clientLabel} has been received, we shall get back to you as soon as possible.</p>
        <p>Before utilising the AirQo API, your client ${clientLabel} has to undergo the process of approval by AirQo administration.</p>
        <p>Once your request is approved, you will receive a confirmation email.</p>
        <p>Please visit our website to learn more about us. <a href="https://airqo.net/">AirQo</a></p>
        ${referenceRow}
    </td>
  </tr>`;
    return constants.EMAIL_BODY({ email, content, name });
  },
  yearEndSummary: ({
    username = "",
    email = "",
    engagementTier = "",
    activityDuration = {},
    topServiceDescription = "",
    topServices = [],
    mostUsedEndpoints = [],
  } = {}) => {
    const content = `<tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        
        <p>Congratulations on an amazing year with AirQo! 🎉</p>
        
        ${
          engagementTier ||
          activityDuration.description ||
          topServiceDescription
            ? `
          <div style="margin: 24px 0;">
            <h2 style="color: #344054; font-size: 20px; font-weight: 600; margin-bottom: 16px;">
              🌟 Your 2024 Highlights 🌟
            </h2>
            
            ${
              engagementTier
                ? `<p><strong>Engagement Level:</strong> ${engagementTier}</p>`
                : ""
            }
            ${
              activityDuration.description
                ? `<p><strong>Activity Duration:</strong> ${activityDuration.description}</p>`
                : ""
            }
            
            ${
              topServiceDescription
                ? `<p style="margin-top: 16px;"><strong>Top Service:</strong> ${topServiceDescription}</p>`
                : ""
            }
          </div>`
            : ""
        }
        
        ${
          topServices && topServices.length > 0
            ? `
          <div style="margin: 24px 0;">
            <h3 style="color: #344054; font-size: 18px; font-weight: 600; margin-bottom: 12px;">
              Most Used Services:
            </h3>
            ${topServices
              .slice(0, 3)
              .map(
                (service, index) => `
                  <p style="margin: 8px 0;">
                    ${index + 1}. <strong>${service.service}</strong> (Used ${
                      service.count
                    } times)
                  </p>
                `,
              )
              .join("")}
          </div>`
            : ""
        }
        
        <p style="margin-top: 24px;">Thank you for being an incredible part of our community!</p>
        
        <p>Best wishes,<br/>The AirQo Team</p>
        
        <p style="margin-top: 24px;">
          Please visit our website to learn more about us. <a href="https://airqo.net/" style="color: #0066CC;">AirQo</a>
        </p>
        <p>You can also access our data through the AirQo mobile app.</p>
      </td>
    </tr>`;

    return constants.EMAIL_BODY({ email, content, name: username });
  },
  afterClientActivation: ({
    name = "",
    email,
    client_id = "",
    clientName = "",
  } = {}) => {
    const clientLabel = clientName
      ? `${escapeHtml(clientName)} (ID: <strong>${escapeHtml(String(client_id))}</strong>)`
      : `<strong>${escapeHtml(String(client_id))}</strong>`;
    const content = `<tr>
    <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>Congratulations! Your API client ${clientLabel} has been successfully activated.</p>
        <p>If you have any questions or need assistance, please don't hesitate to reach out to our customer support team. We are here to help.</p>
        <p>Thank you for choosing AirQo Nexus, and we look forward to helping you achieve your goals.</p>
        <p>Sincerely,</p>
        <p>The AirQo Data Team</p>
    </td>
  </tr>`;
    return constants.EMAIL_BODY({ email, content, name });
  },
  afterClientDeactivation: ({ name = "", email, client_id = "" } = {}) => {
    const content = `
    <tr>
         <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
             <p>We are writing to inform you that your AirQo API client with ID: <strong> ${escapeHtml(String(client_id))} </strong> has been successfully deactivated.</p>
             <p>This action means that the client will no longer be able to access the AirQo API services until it is reactivated.</p>
             <p>If you have any questions or need further assistance, please do not hesitate to contact our support team.</p>
             <p>Thank you for your understanding.</p>
             <p>Best regards,</p>
             <p>The AirQo Team</p>
       </td>
  </tr>`;

    return constants.EMAIL_BODY({ email, content, name });
  },
  clientActivationDeclined: ({
    name = "",
    email,
    client_id = "",
    clientName = "",
    reason = null,
  } = {}) => {
    const clientLabel = clientName
      ? `<strong>${escapeHtml(clientName)}</strong> (ID: <strong>${escapeHtml(String(client_id))}</strong>)`
      : `<strong>${escapeHtml(String(client_id))}</strong>`;
    const reasonRow = reason
      ? `<p><strong>Reason:</strong> ${escapeHtml(reason)}</p>`
      : "";
    const content = `<tr>
    <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>Thank you for your interest in the AirQo API.</p>
        <p>After review, your request to activate your API client ${clientLabel} has not been approved at this time.</p>
        ${reasonRow}
        <p>If you believe this was a mistake, or you can share more about how you plan to use the API, please reply to <a href="mailto:support@airqo.net">support@airqo.net</a>. You can also request activation again from your API client settings.</p>
        <p>Best regards,</p>
        <p>The AirQo Data Team</p>
    </td>
  </tr>`;
    return constants.EMAIL_BODY({ email, content, name });
  },
  welcome_kcca: (firstName, lastName, password, email) => {
    const name = firstName + " " + lastName;
    const content = ` <tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                    Welcome to the KCCA AirQo air quality monitoring platform.
                                    <br />
                                    Your username is: ${email}
                                    <br />
                                    Your password is: ${password}
                                    <br /><br />
                                    You can always change your password in your account settings after login. Follow this link to access the dashboard right
                                    now: ${constants.LOGIN_PAGE}
                                    <br />
                                    A guide to using AirQo Nexus will be found under the Documentation section of AirQo Nexus
                                    <br /><br />
                                    PLEASE DO NOT REPLY TO THIS EMAIL. For KCCA related questions, please contact:
                                    <ul>
                                        <li>Sadam Yiga: <span
                                                style="color: #135DFF; font-size: 14px; font-family: Inter; font-weight: 400; line-height: 20px; word-wrap: break-word;">syiga@kcca.go.ug</span>
                                        </li>
                                        <li>Eleth Nakazzi: <span
                                                style="color: #135DFF; font-size: 14px; font-family: Inter; font-weight: 400; line-height: 20px; word-wrap: break-word;">enakazzi@kcca.go.ug</span>
                                        </li>
                                    </ul>
                                    <br />
                                    If you experience any technical challenges or wish to offer suggestions, please contact us at
                                    <span
                                        style="color: #135DFF; font-size: 14px; font-family: Inter; font-weight: 400; line-height: 20px; word-wrap: break-word;">support@airqo.net</span>
                                </td>
                            </tr>`;
    return constants.EMAIL_BODY({ email, content, name });
  },
  welcome_general: (firstName, lastName, password, email) => {
    const name = firstName + " " + lastName;
    const content = `<tr>
                         <td
                             style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                             <p>Welcome to AirQo Nexus!! 🎉🎉</p>
                             <p>Your login details are:</p>
                             <ul>
                                 <li>USERNAME: ${email}</li>
                                 <li>PASSWORD: ${password}</li>
                                 <li>Access your dashboard: <a href="${constants.LOGIN_PAGE}">LOGIN</a></li>
                             </ul>
                             <p>Key Documentations:</p>
                             <ul>
                                 <li><a href="https://docs.airqo.net/airqo-rest-api-documentation/">API Documentation</a></li>
                                 <li><a href="https://docs.airqo.net/airqo-terms-and-conditions/HxYx3ysdA6k0ng6YJkU3/">AirQo Terms and Conditions</a></li>
                                 <li><a href="https://docs.airqo.net/airqo-platform/">User Guide</a></li>
                             </ul>
                             <p>For support, contact us at support@airqo.net. This is an automated message. Do not reply</p>
                             <p>Best regards, AirQo Data Team</p>
                         </td>
                    </tr>`;
    return constants.EMAIL_BODY({ email, content, name });
  },
  user_updated: ({
    firstName = "",
    lastName = "",
    updatedUserDetails = {},
    email = "",
  } = {}) => {
    // Safely handle updated fields
    let updatedFields = "";
    const fieldKeys = Object.keys(updatedUserDetails);

    if (fieldKeys.length > 0) {
      updatedFields = "<ol>\n";
      fieldKeys.forEach((field) => {
        // Escape HTML in field names to prevent XSS
        const safeField = escapeHtml(String(field));
        updatedFields += ` <li>${safeField}</li>\n`;
      });
      updatedFields += "</ol>";
    } else {
      updatedFields = "<p><em>No specific field details available.</em></p>";
    }

    const content = ` <tr>
                            <td
                                style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                Your AirQo account details have been updated.
                                <br />
                                The following fields have been updated:
                                
                                ${updatedFields}
                                
                                <br />
                                If this activity sounds suspicious to you, please reach out to your organization's administrator immediately.
                                <br />
                                If you are using the AirQo web platform, follow this link to access AirQo Nexus: ${constants.LOGIN_PAGE}
                                <br />
                                <br />
                                If you are using the AirQo mobile app, you can view your updated details directly within the app.
                                <br />
                                <br />
                            </td>
                        </tr>`;
    const name = `${firstName} ${lastName}`.trim() || "User";

    return constants.EMAIL_BODY({ email, content, name });
  },
  site_activity: ({
    firstName = "",
    lastName = "",
    siteActivityDetails = {},
    email = "",
  }) => {
    // Safely handle site activity details
    let updatedFields = "";
    const siteEntries = Object.entries(siteActivityDetails);

    if (siteEntries.length > 0) {
      updatedFields = "<ol>\n";
      siteEntries.forEach(([key, value]) => {
        // Escape HTML in values to prevent XSS
        const safeValue =
          typeof value === "string" ? escapeHtml(value) : String(value);
        updatedFields += ` <li> ${escapeHtml(key)}: "${safeValue}"</li>\n`;
      });
      updatedFields += "</ol>";
    } else {
      updatedFields = "<p><em>No specific activity details available.</em></p>";
    }

    const content = ` <tr>
                            <td
                                style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                You have just performed an activity on an AirQo Device or Site.
                                <br />
                                The following are the details:
                               
                                ${updatedFields}
                            
                                <br />
                                If this activity sounds suspicious to you, please reach out to your organization's administrator.
                                <br />
                                If you are using the AirQo web platform, follow this link to access AirQo Nexus: ${constants.LOGIN_PAGE}
                                <br />
                                <br />
                                If you are using the AirQo mobile app, you can view the activity details directly within the app.
                                <br />
                                <br />
                            </td>
                        </tr>`;
    const name = firstName + " " + lastName;

    return constants.EMAIL_BODY({ email, content, name });
  },
  field_activity: ({
    firstName = "",
    lastName = "",
    activityDetails = {},
    deviceDetails = {},
    email = "",
    activityType = "recall", // Parameter to determine activity type
  }) => {
    // Safely create activity details list
    const activityEntries = Object.entries(activityDetails);
    let activityDetailsList = "";

    if (activityEntries.length > 0) {
      activityDetailsList = activityEntries
        .map(([key, value]) => {
          // Escape HTML in values to prevent XSS
          const safeKey = escapeHtml(String(key));
          const safeValue =
            typeof value === "string"
              ? escapeHtml(value)
              : escapeHtml(String(value));
          return `<li>${safeKey}: "${safeValue}"</li>`;
        })
        .join("\n");
    } else {
      activityDetailsList = "<li><em>No activity details available</em></li>";
    }

    // Safely create device details list
    const deviceEntries = Object.entries(deviceDetails);
    let deviceDetailsList = "";

    if (deviceEntries.length > 0) {
      deviceDetailsList = deviceEntries
        .map(([key, value]) => {
          // Escape HTML in values to prevent XSS
          const safeKey = escapeHtml(String(key));
          const safeValue =
            typeof value === "string"
              ? escapeHtml(value)
              : escapeHtml(String(value));
          return `<li>${safeKey}: "${safeValue}"</li>`;
        })
        .join("\n");
    } else {
      deviceDetailsList = "<li><em>No device details available</em></li>";
    }

    // Create appropriate action message based on activity type
    const actionMessages = {
      recall: "A device has been recalled in your AirQo system.",
      deployment: "A device has been deployed in your AirQo system.",
      maintenance:
        "Device maintenance has been performed in your AirQo system.",
      inspection:
        "A device inspection has been completed in your AirQo system.",
    };

    const actionMessage =
      actionMessages[activityType] ||
      "A field activity has been performed in your AirQo system.";

    const content = `
      <tr>
          <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
              ${actionMessage}
              <br />
              <strong>Here are the details:</strong>
              <br />
              <strong>Activity Details:</strong>
              <ol>${activityDetailsList}</ol>
              <strong>Device Details:</strong>
              <ol>${deviceDetailsList}</ol>
              <br />
              If you have any questions or concerns regarding this action, please contact your organization's administrator.
              <br />
              If you are using the AirQo web platform, you can access AirQo Nexus here: ${constants.LOGIN_PAGE}
              <br /><br />
              If you are using the AirQo mobile app, you can view the activity details directly within the app.
              <br /><br />
          </td>
      </tr>`;

    const name = `${firstName} ${lastName}`.trim() || "User";
    return constants.EMAIL_BODY({ email, content, name });
  },
  token_compromised: ({
    firstName = "",
    lastName = "",
    ip = "",
    email = "",
  } = {}) => {
    const name = firstName + " " + lastName;
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>Suspected unauthorized access detected with your AIRQO API token from <strong>IP address ${ip}</strong>.</p>
        <p>Consider changing your AirQo Account password. Additionally, whitelist your respective IP address by updating the CLIENT associated with your TOKEN.</p>
        <p>Report any further suspicious activities.</p>
        <p>If you are using the AirQo web platform, <a href="${constants.LOGIN_PAGE}">Follow this link</a> to access AirQo Nexus: ${constants.LOGIN_PAGE}</p>
        <p>If you are using the AirQo mobile app, you can manage your API token settings directly within the app.</p>
      </td>
    </tr>
   `;

    return constants.EMAIL_BODY({ email, content, name });
  },
  tokenExpired: ({
    firstName = "",
    lastName = "",
    email = "",
    token = "",
    tokenName = "",
    expires = null,
  } = {}) => {
    const name = firstName + " " + lastName;
    const { maskedToken, tokenLabel, expiryLine, securityTip } =
      buildTokenEmailSegment({ token, tokenName, expires, expiredMode: true });
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>Your AirQo API token <strong>${maskedToken}</strong>${tokenLabel} has expired.</p>
        ${expiryLine}
        <p>To continue accessing our services, you can refresh your token directly — no need to create a new API client. Simply log in to <a href="${constants.LOGIN_PAGE}">AirQo Nexus</a>, go to <a href="${API_SETTINGS_URL}">your API settings</a>, and regenerate your token from your existing client.</p>
        <p>If you are using the AirQo mobile app, you can manage your API token settings directly within the app.</p>
        ${securityTip}
      </td>
    </tr>
    `;

    return constants.EMAIL_BODY({ email, content, name });
  },
  newDeviceLogin: ({
    firstName = "",
    lastName = "",
    email = "",
    os = "Unknown OS",
    browser = "Unknown Browser",
    deviceType = "Unknown",
    location = null,
    loginTime = new Date(),
  } = {}) => {
    const name = `${firstName} ${lastName}`.trim() || "User";
    const timeStr = loginTime instanceof Date ? loginTime.toUTCString() : String(loginTime);
    const locationLine = location
      ? `<p><strong>Location:</strong> ${escapeHtml(location)}</p>`
      : "";
    const loginPageLine = constants.LOGIN_PAGE
      ? `<p>If you are using the AirQo web platform, <a href="${escapeHtml(constants.LOGIN_PAGE)}">click here</a> to review your account security settings.</p>`
      : "";
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>We noticed a new sign-in to your AirQo account from a device we don't recognise.</p>
        <p><strong>Device:</strong> ${escapeHtml(deviceType)} &mdash; ${escapeHtml(os)}, ${escapeHtml(browser)}</p>
        ${locationLine}
        <p><strong>Time:</strong> ${timeStr}</p>
        <p>If this was you, you can safely ignore this email. If you don't recognise this activity, please change your password immediately and contact our support team at <a href="mailto:support@airqo.net">support@airqo.net</a>.</p>
        ${loginPageLine}
      </td>
    </tr>
    `;
    return constants.EMAIL_BODY({ email, content, name });
  },
  tokenExpiringSoon: ({
    firstName = "",
    lastName = "",
    email = "",
    token = "",
    tokenName = "",
    expires = null,
    daysRemaining = null,
  } = {}) => {
    const name = firstName + " " + lastName;
    const { maskedToken, tokenLabel, expiryLine, securityTip } =
      buildTokenEmailSegment({
        token,
        tokenName,
        expires,
        expiredMode: false,
        daysRemaining,
      });
    const tokenCallout = `
      <div style="margin:16px 0; padding:12px 16px; background:#FFF8E7; border-left:4px solid #F5A623; border-radius:4px;">
        <span style="font-size:14px;"><strong>Token:</strong> <code>${maskedToken}</code>${tokenLabel}</span>
      </div>`;
    const content = `
      <tr>
        <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
          <p>One of your AirQo API tokens is expiring soon. Please regenerate it before it expires to avoid any interruption to your API access.</p>
          ${tokenCallout}
          ${expiryLine}
          <p>To regenerate, log in to <a href="${constants.LOGIN_PAGE}">AirQo Nexus</a>, go to <a href="${API_SETTINGS_URL}">your API settings</a>, and regenerate your token from your existing client — no need to create a new one.</p>
          <p>If you are using the AirQo mobile app, you can manage your API token settings directly within the app.</p>
          <p>If you have already regenerated this token, please ignore this message.</p>
          ${securityTip}
        </td>
      </tr>
    `;

    return constants.EMAIL_BODY({ email, content, name });
  },
  updateProfilePrompt: ({ firstName = "", lastName = "", email = "" }) => {
    const name = `${firstName} ${lastName}`;
    let content = "";
    content = `
      <tr>
        <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
          <p>We noticed that your first name and last name are not yet set in your profile. Updating these details will enhance your experience with our service.</p>
          <p>If you are using the AirQo web platform, please visit AirQo Nexus to update your profile with your full name.</p>
          <p>If you are using the AirQo mobile app, you can update your profile directly within the app.</p>
          <p>If you have already updated your name, please ignore this message.</p>
        </td>
      </tr>
    `;

    return constants.EMAIL_BODY({ email, content, name });
  },
  tokenAutoSuspended: ({
    firstName = "",
    lastName = "",
    email = "",
    token = "",
    tokenName = "",
    suspensionReason = "",
    suspendedAt = new Date(),
  } = {}) => {
    const name = `${firstName} ${lastName}`.trim() || "User";
    const { maskedToken, tokenLabel } = buildTokenEmailSegment({ token, tokenName });
    const timeStr = suspendedAt instanceof Date
      ? suspendedAt.toUTCString()
      : String(suspendedAt);
    const reasonLine = suspensionReason
      ? `<p><strong>Reason detected:</strong> ${escapeHtml(suspensionReason)}</p>`
      : "";
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>Our automated security system has suspended one of your AirQo API tokens as a precaution.</p>
        <div style="margin:16px 0; padding:12px 16px; background:#FFF3CD; border-left:4px solid #F59E0B; border-radius:4px;">
          <p style="margin:0;"><strong>Token:</strong> <code>${maskedToken}</code>${tokenLabel}</p>
          <p style="margin:4px 0 0;"><strong>Suspended at:</strong> ${timeStr}</p>
          ${reasonLine}
        </div>
        <p>This may be a false positive — for example, if you access the API from both a browser and a server-side application, or if you recently updated your API client. If this activity was expected, please follow the steps below to reinstate your token.</p>
        <p><strong>What to do next:</strong></p>
        <ol style="padding-left:20px;">
          <li>Log in to <a href="${constants.LOGIN_PAGE}">AirQo Nexus</a> and go to <a href="${API_SETTINGS_URL}"><strong>your API settings</strong></a>.</li>
          <li>Locate the affected token (<code>${maskedToken}</code>${tokenLabel}) on your API client card.</li>
          <li>If it shows as suspended, use the <strong>Reinstate</strong> option to restore access.</li>
          <li>Alternatively, use <strong>Regenerate Token</strong> on your existing client to issue a fresh token — this does not require creating a new client.</li>
        </ol>
        <p>If this activity was <strong>not</strong> expected and you did not make these requests, your token may have been compromised. In that case:</p>
        <ul style="padding-left:20px;">
          <li>Do <strong>not</strong> reinstate the token — regenerate a new one instead.</li>
          <li>Review any applications or integrations that use this token and update them with the new value.</li>
          <li>Contact us at <a href="mailto:support@airqo.net">support@airqo.net</a> if you need further assistance.</li>
        </ul>
        <p style="margin-top:16px; padding:12px; background:#F0F4FF; border-left:4px solid #4A6CF7; border-radius:4px;"><strong>Security tip:</strong> To reduce the chance of this happening again, consider enabling the client secret requirement for your API client in <a href="${API_SETTINGS_URL}"><strong>your API settings</strong></a>. When enabled, every request must include your client secret via the <code>X-Client-Secret</code> header, providing an extra layer of protection even if your token is exposed.</p>
        ${/compromise.activity|exposed|public.facing/i.test(suspensionReason) ? `
        <h4 style="margin-top:24px; color:#D92D20;">Review your deployment approach</h4>
        <p>
          Suspensions triggered by high-volume compromise activity are almost always caused
          by an API token embedded directly in browser-side code or a public-facing
          application where web scrapers can harvest it. Please review the following before
          reinstating or regenerating your token:
        </p>
        <ul style="padding-left:20px;">
          <li style="margin-bottom:8px;">
            <strong>Never embed your token in frontend code:</strong> Tokens placed in
            JavaScript files, HTML source, or environment variables bundled into a web app
            are visible to anyone who opens browser DevTools or inspects network traffic.
            Always keep your token server-side.
          </li>
          <li style="margin-bottom:8px;">
            <strong>Use a backend proxy:</strong> If your website or mobile app needs AirQo
            data, route requests through your own backend server. Your server holds the token
            and proxies the response — the token never reaches the browser.
          </li>
          <li style="margin-bottom:8px;">
            <strong>Audit your public repositories:</strong> Search your GitHub, GitLab, or
            Bitbucket repositories for your token string. If it was ever committed, treat it
            as compromised and rotate it immediately, even if the commit has since been deleted.
          </li>
          <li style="margin-bottom:8px;">
            <strong>Check your browser network tab:</strong> Open DevTools &rsaquo; Network
            on your own application and filter requests to the AirQo API. If you can see
            your token in a request URL or header, it is also visible to scrapers — move
            those calls to your backend before generating a new token.
          </li>
        </ul>` : ""}
      </td>
    </tr>
    `;
    return constants.EMAIL_BODY({ email, content, name });
  },

  bypassExpiryReminder: ({
    firstName = "",
    lastName = "",
    email = "",
    token = "",
    tokenName = "",
    bypassLabel = "",
    clientName = "",
    expiresAt = new Date(),
  } = {}) => {
    const name = `${firstName} ${lastName}`.trim() || "User";
    const { maskedToken, tokenLabel } = buildTokenEmailSegment({ token, tokenName });
    // A client's exemption covers all of its tokens, so name the client.
    const subject = clientName
      ? `<strong>Client:</strong> ${escapeHtml(clientName)}`
      : `<strong>Token:</strong> <code>${maskedToken}</code>${tokenLabel}`;
    const expiryStr = expiresAt instanceof Date
      ? expiresAt.toUTCString()
      : new Date(expiresAt).toUTCString();
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>A security exemption on one of your AirQo API ${clientName ? "clients" : "tokens"} is expiring soon.</p>
        <div style="margin:16px 0; padding:12px 16px; background:#F0F4FF; border-left:4px solid #4A6CF7; border-radius:4px;">
          <p style="margin:0;">${subject}</p>
          <p style="margin:4px 0 0;"><strong>Exemption:</strong> ${escapeHtml(bypassLabel)}</p>
          <p style="margin:4px 0 0;"><strong>Expires at:</strong> ${expiryStr}</p>
        </div>
        <p>Once this exemption expires, ${clientName ? "it no longer covers the client's tokens" : "normal automated security detection resumes for this token"}. If your integration's traffic pattern (e.g. dynamic/serverless egress IPs) still needs this exemption, please contact <a href="mailto:support@airqo.net">support@airqo.net</a> before the expiry date to request a renewal.</p>
        <p>If this exemption is no longer needed, no action is required — it will lapse automatically.</p>
      </td>
    </tr>
    `;
    return constants.EMAIL_BODY({ email, content, name });
  },

  subscriptionPastDueReminder: ({
    firstName = "",
    lastName = "",
    email = "",
    subscriptionId = "",
  } = {}) => {
    const name = `${firstName} ${lastName}`.trim() || "User";
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>We were unable to process the latest payment for your AirQo subscription${
          subscriptionId ? ` (<code>${escapeHtml(subscriptionId)}</code>)` : ""
        }.</p>
        <div style="margin:16px 0; padding:12px 16px; background:#FFF3CD; border-left:4px solid #F59E0B; border-radius:4px;">
          <p style="margin:0;">Your subscription is now past due. To avoid any interruption to your access, please update your payment details as soon as possible.</p>
        </div>
        <p>Log in to <a href="${constants.LOGIN_PAGE}">AirQo Nexus</a> and visit your billing settings to update your payment method.</p>
        <p>If you believe this is a mistake or need help, contact us at <a href="mailto:support@airqo.net">support@airqo.net</a>.</p>
      </td>
    </tr>
    `;
    return constants.EMAIL_BODY({ email, content, name });
  },

  bypassExpired: ({
    firstName = "",
    lastName = "",
    email = "",
    token = "",
    tokenName = "",
    bypassLabel = "",
    clientName = "",
  } = {}) => {
    const name = `${firstName} ${lastName}`.trim() || "User";
    const { maskedToken, tokenLabel } = buildTokenEmailSegment({ token, tokenName });
    // A client's exemption covers all of its tokens, so name the client.
    const subject = clientName
      ? `<strong>Client:</strong> ${escapeHtml(clientName)}`
      : `<strong>Token:</strong> <code>${maskedToken}</code>${tokenLabel}`;
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>A security exemption on one of your AirQo API ${clientName ? "clients" : "tokens"} has expired and has been automatically removed.</p>
        <div style="margin:16px 0; padding:12px 16px; background:#FFF3CD; border-left:4px solid #F59E0B; border-radius:4px;">
          <p style="margin:0;">${subject}</p>
          <p style="margin:4px 0 0;"><strong>Exemption removed:</strong> ${escapeHtml(bypassLabel)}</p>
        </div>
        <p>${clientName ? "This exemption no longer covers the client's tokens. An exemption granted to an individual token is not affected." : "Normal automated security detection now applies to this token again."} If your integration still relies on this exemption (for example, a serverless setup with rotating egress IPs) and you start seeing suspensions or blocked requests, please contact <a href="mailto:support@airqo.net">support@airqo.net</a> to discuss a renewal.</p>
      </td>
    </tr>
    `;
    return constants.EMAIL_BODY({ email, content, name });
  },

  bypassReportDigest: ({
    recipients,
    bypasses = [],
    exemptClients = [],
    events = [],
    ipSpread = [],
    overPlan = [],
    ownerlessTokens = {},
  } = {}) => {
    const today = new Date().toLocaleDateString("en-US", {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
    });

    const describeBypasses = (list) =>
      list
        .map((b) => {
          const expiry = b.expires_at
            ? new Date(b.expires_at).toDateString()
            : "no expiry set";
          return `${escapeHtml(b.type)} (expires: ${expiry})`;
        })
        .join("; ");

    // The name alone may not be unique, and an admin needs the ID to change a
    // client's settings.
    const describeClient = (name, { client_id, owner_email }) =>
      `<strong>${escapeHtml(name || String(client_id))}</strong>` +
      (client_id
        ? ` (client ID ${escapeHtml(String(client_id))}, owned by ${escapeHtml(owner_email || "unknown user")})`
        : "");

    // Statistics per event type: totals first, then the busiest sources.
    const MAX_SOURCES_PER_EVENT = 10;
    const eventsByLabel = (events || []).reduce((acc, event) => {
      (acc[event.label] = acc[event.label] || []).push(event);
      return acc;
    }, {});
    const describeEvents = (filter) => Object.entries(eventsByLabel)
      .filter(([, list]) => filter(list[0]))
      .map(([label, list]) => {
        const total = list.reduce((sum, e) => sum + e.count, 0);
        const top = list
          .slice(0, MAX_SOURCES_PER_EVENT)
          .map(
            (e) =>
              `<li>${describeClient(e.name, e)}: ${e.count}, last on ${new Date(e.last_at).toUTCString()}${e.last_detail ? ` (${escapeHtml(e.last_detail)})` : ""}</li>`,
          )
          .join("");
        const more = list.length - MAX_SOURCES_PER_EVENT;
        const unit = escapeHtml(list[0].unit || "client");
        return `
    <li style="margin-bottom: 8px;">
      ${escapeHtml(label)}: <strong>${total}</strong> time(s) across ${list.length} ${unit}(s)
      <ul>${top}${more > 0 ? `<li>and ${more} more ${unit}(s)</li>` : ""}</ul>
    </li>`;
      })
      .join("");
    const isRefusal = (e) =>
      ["plan_limit_refused", "internal_service_limited"].includes(e.type);
    const eventRows = describeEvents((e) => !isRefusal(e));
    const refusalRows = describeEvents(isRefusal);
    const spreadRows = (ipSpread || [])
      .map(
        (e) => `
    <li style="margin-bottom: 8px;">
      Exempt client ${describeClient(e.client_name, e)} was used from many IPs on ${e.days} of the
      last 7 days: at least ${e.max_ips} IPs on the busiest day, ${e.calls} calls on those days
    </li>`,
      )
      .join("");
    const overPlanRows = (overPlan || [])
      .slice(0, MAX_SOURCES_PER_EVENT)
      .map(
        (e) => `
    <li style="margin-bottom: 8px;">
      ${describeClient(e.client_name, e)}: on the ${escapeHtml(e.tier)} plan (${e.limit} requests an hour),
      over the limit in ${e.hours} hour(s), up to ${e.max_calls} requests in one hour
    </li>`,
      )
      .join("");
    const moreOverPlan = (overPlan || []).length - MAX_SOURCES_PER_EVENT;
    const overPlanSection = overPlanRows
      ? `
        <p>
          Request limits are not enforced here yet. If they were, these clients would have been refused in
          the last 7 days. This is an estimate: it uses each client's current plan, and can miss clients that
          share one owner's allowance. If one of them is our own service, mark it as internal before turning the
          limits on.
        </p>
        <ul>${overPlanRows}${moreOverPlan > 0 ? `<li>and ${moreOverPlan} more client(s)</li>` : ""}</ul>`
      : "";
    const ownerless = ownerlessTokens || {};
    const ownerlessSection = ownerless.total
      ? `
        <p>
          <strong>${ownerless.total}</strong> unexpired token(s) have no owner, because the account or the
          client was deleted. ${ownerless.working} of them still work, and ${ownerless.used} of those were used
          in the last 7 days. Nothing was changed: they stop working when they expire.
        </p>`
      : "";
    const activitySection =
      (eventRows || spreadRows
        ? `
        <p>Security activity since the last report:</p>
        <ul>${eventRows}${spreadRows}</ul>`
        : "") +
      (refusalRows
        ? `
        <p>Clients refused most often, because they reached a request limit:</p>
        <ul>${refusalRows}</ul>`
        : "") +
      overPlanSection +
      ownerlessSection +
      ([events, ipSpread, overPlan, ownerlessTokens].includes(null)
        ? "<p><strong>Some activity statistics could not be loaded.</strong></p>"
        : "");

    const clientRows = (exemptClients || [])
      .map(
        (entry) => `
    <li style="margin-bottom: 8px;">
      Client ${describeClient(entry.client_name, entry)}
      — ${describeBypasses(entry.bypasses)}${entry.reason ? `. Reason: ${escapeHtml(entry.reason)}` : ""}
    </li>`,
      )
      .join("");
    const clientSection = clientRows
      ? `
        <p>
          <strong>${exemptClients.length}</strong> API client(s) are exempt. These exemptions apply to
          every token the client has or creates.
        </p>
        <ul>${clientRows}</ul>`
      : exemptClients === null
        ? "<p><strong>Exempt API clients could not be loaded, so this report is incomplete.</strong></p>"
        : "";

    const rows = bypasses
      .map((entry) => {
        const bypassList = describeBypasses(entry.bypasses);
        return `
    <li style="margin-bottom: 8px;">
      Token ending in <strong>...${escapeHtml(entry.token_suffix || "XXXX")}</strong>
      ${entry.token_name ? `(${escapeHtml(entry.token_name)}) ` : ""}
      owned by <strong>${escapeHtml(entry.owner_email || "unknown user")}</strong>
      — ${bypassList}
    </li>`;
      })
      .join("");

    const tokenSection = rows
      ? `
        <p>
          <strong>${bypasses.length}</strong> token(s) currently have at least one active
          security-detection bypass (anomaly detection, high-compromise auto-suspension, or
          IP-blacklist blocking). Review below and revoke any exemption that is no longer needed.
        </p>
        <ul>${rows}</ul>`
      : "";

    // Only what there is something to say about.
    const countEvents = (filter) =>
      (events || []).filter(filter).reduce((sum, e) => sum + e.count, 0);
    const highlights = [
      [bypasses.length, "token(s) with a security exemption"],
      [(exemptClients || []).length, "client(s) with an exemption or internal setting"],
      [countEvents((e) => !isRefusal(e)), "security event(s)"],
      [countEvents(isRefusal), "request(s) refused at a request limit"],
      [(overPlan || []).length, "client(s) above their plan's limit, which is not enforced yet"],
      [ownerless.total || 0, "token(s) without an owner"],
    ]
      .filter(([count]) => count > 0)
      .map(([count, text]) => `<li><strong>${count}</strong> ${text}</li>`)
      .join("");
    const summary = highlights
      ? `
        <p>At a glance:</p>
        <ul>${highlights}</ul>`
      : "";

    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <h3>Weekly API Security and Usage Report — ${today}</h3>${summary}${tokenSection}${clientSection}${activitySection}
      </td>
    </tr>
    `;
    return constants.EMAIL_BODY({
      email: constants.SUPPORT_EMAIL,
      content,
      name: "Admin",
    });
  },

  existing_user: ({ firstName = "", lastName = "", email = "" } = {}) => {
    const name = firstName + " " + lastName;
    const FORGOT_PAGE = `${constants.NEXUS_BASE_URL}/user/forgotPwd`;
    const content = `
    <tr>
     <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
       <p>You already exist as an AirQo User.</p>
       <p>For AirQo Web, please use the FORGOT PASSWORD feature by clicking <a href="${FORGOT_PAGE}" style="color: blue; text-decoration: underline;">HERE</a>.</p>
       <p>For AirQo Mobile, please use the FORGOT PASSWORD feature in the app.</p>
     </td>
    </tr>
    `;

    return constants.EMAIL_BODY({ email, content, name });
  },
  user_assigned: (firstName, lastName, assignedTo, email) => {
    const name = firstName + " " + lastName;
    const content = ` <tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                Hello ${name},
                                    <br />
                                    You have been assigned to a new Group: ${assignedTo}.
                                    <br />
                                    Please login to access your new Group.
                                    <br />
                                    If you have any questions or concerns, please feel free to contact your organization's administrator.
                                    <br />
                                    If you are using the AirQo web platform, Click here to log in: ${constants.LOGIN_PAGE}
                                    <br />
                                    <br />
                                    If you are using the AirQo mobile app, you can view your new group directly within the app.
                                    <br />
                                    <br />
                                </td>
                            </tr>`;

    return constants.EMAIL_BODY({ email, content, name });
  },
  forgotten_password_updated: (firstName, lastName, email) => {
    const name = firstName + " " + lastName;
    const content = ` <tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                Your AirQo account password has been successfully reset.
                                <br />
                                If you did not initiate this password reset, please reach out to your organization's administrator immediately.
                                    <br />
                                    <br />
                                    If you are using the AirQo web platform, follow this link to access <a href="${constants.LOGIN_PAGE}">AirQo Nexus:</a>
                                    <br />
                                    Or Paste this link into your browser: ${constants.LOGIN_PAGE}
                                    <br />
                                    <br />
                                    If you are using the AirQo mobile app, you can log in directly within the app using your new password.
                                    <br />
                                    <br />
                                </td>
                            </tr>`;
    return constants.EMAIL_BODY({ email, content, name });
  },
  password_set: (firstName, lastName, email) => {
    const name = [firstName, lastName].filter(Boolean).join(" ") || email;
    const content = `<tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                A password has been added to your AirQo account. You can now sign in with your email and password as well as your social sign-in.
                                <br />
                                If you did not add this password, please reset your password and reach out to your organization's administrator immediately.
                                    <br />
                                    <br />
                                    If you are using the AirQo web platform, follow this link to access <a href="${constants.LOGIN_PAGE}">AirQo Nexus:</a>
                                    <br />
                                    Or Paste this link into your browser: ${constants.LOGIN_PAGE}
                                    <br />
                                    <br />
                                </td>
                            </tr>`;
    return constants.EMAIL_BODY({ email, content, name });
  },
  known_password_updated: (firstName, lastName, email) => {
    const name = firstName + " " + lastName;
    const content = `<tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                Your AirQo account password has been successfully updated.
                                <br />
                                If you did not initiate this password update, please reach out to your organization's administrator immediately.
                                    <br />
                                    <br />
                                    If you are using the AirQo web platform, follow this link to access <a href="${constants.LOGIN_PAGE}">AirQo Nexus right now:</a>
                                    <br />
                                    Or Paste this link into your browser: ${constants.LOGIN_PAGE}
                                    <br />
                                    <br />
                                    If you are using the AirQo mobile app, you can log in directly within the app using your new password.
                                    <br />
                                    <br />
                                </td>
                            </tr>`;
    return constants.EMAIL_BODY({ email, content, name });
  },
  join_by_email: (email, token) => {
    const content = `<tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                To get started with "Knowing Your Air" and Breathing Clean, we need to verify your email address.
                                    <br /><br />
                                    Please Enter the code: ${token}
                                    <br /><br />
                                    That's it! Once verified, you'll gain access to all the app's features. Enjoy tracking your air quality and making
                                    informed decisions for a healthier life.
                                    <br />
                                    <br />
                                    Enter this code directly in the AirQo mobile app to verify your email.
                                    <br />
                                    <br />
                                </td>
                            </tr>`;
    return constants.EMAIL_BODY({ email, content });
  },
  signInLinkEmail: ({ email, link }) => {
    const content = `<tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                Click the button below to securely sign in to your AirQo account. This link is time-sensitive, so please use it soon.
                                    <br /><br />
                                    <a href="${link}" target="_blank">
                                        <div
                                            style="width: 20%; height: 100%; padding-left: 32px; padding-right: 32px; padding-top: 16px; padding-bottom: 16px; background: #135DFF; border-radius: 1px; justify-content: center; align-items: center; gap: 10px; display: inline-flex">
                                            <div
                                                style="text-align: center; color: white; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word">
                                                Sign in</div>
                                        </div>
                                    </a>
                                    <br /><br />
                                    Trouble with the button? Paste this URL into your browser:
                                    <br />
                                    <a href="${link}" target="_blank">${link}</a>
                                    <br /><br />
                                    <div
                                        style="width: 100%; opacity: 0.60; color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word">
                                        If you didn't request this, you can safely ignore this email — no changes will be made to your account.</div>
                                    <br />
                                    <br />
                                </td>
                            </tr>`;
    return constants.EMAIL_BODY({ email, content });
  },
  authenticate_email: (token, email) => {
    const content = ` <tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                You are about to make changes to your email address.
                                <br />
                                <br />
                                First, you need you to re-authenticate.
                                    <br />
                                Enter the code below in the app.
                                <br />
                                The code: ${token}
                                    <br />
                                    <br />
                                    Enter this code directly in the AirQo mobile app to re-authenticate.
                                    <br />
                                    <br />
                                </td>
                            </tr>`;
    return constants.EMAIL_BODY({ email, content });
  },
  report: (senderEmail, recipientEmail, format) => {
    // Escape HTML in email addresses to prevent XSS
    const safeSenderEmail = escapeHtml(senderEmail);
    const safeRecipientEmail = escapeHtml(recipientEmail);
    const safeFormat = escapeHtml(format);

    const content = `
  <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
          This is an automated notification to inform you that <strong>${safeSenderEmail}</strong> has shared an air quality data report with you.
          <br />
          The attached report was generated from our analytics dashboard and provides insights into key air quality metrics for the specified time period.
          <br />
          <br />
          <strong>Report Details:</strong>
          <ul>
           <li><strong>Format:</strong> ${safeFormat}</li>
           <li><strong>Shared by:</strong> ${safeSenderEmail}</li>
           <li><strong>Generated on:</strong> ${new Date().toLocaleDateString()}</li>
          </ul>
          <br />
          You can access the report in the attachments above. If you have any questions or require further clarification regarding
          the data presented in the report, please feel free to reach out to ${safeSenderEmail} directly or contact our support team.
          <br />
          <br />
          You can also access real-time data through the AirQo web platform or mobile app.
          <br />
          <br />
          <div style="padding: 12px; background-color: #f8f9fa; border-radius: 6px; border-left: 4px solid #135DFF; margin: 16px 0;">
            <p style="margin: 0; font-size: 14px; color: #6c757d;">
              <strong>Need Help?</strong> If you have trouble accessing the report or need assistance interpreting the data, 
              contact our support team at <a href="mailto:support@airqo.net" style="color: #135DFF;">support@airqo.net</a>
            </p>
          </div>
      </td>
  </tr>
  `;

    // Use recipientEmail as the email parameter for EMAIL_BODY
    return constants.EMAIL_BODY({ email: recipientEmail, content });
  },

  requestToJoinGroupByEmail: ({
    email,
    inviterEmail,
    entity_title,
    userExists,
    inviter_name,
    group_description,
    request_id,
    token,
    targetId,
    expires_at,
  }) => {
    // For existing users - direct accept link
    const existingUserAcceptLink = `${constants.NEXUS_BASE_URL}/org-invite?token=${token}&target_id=${targetId}`;

    // For new users - simple registration link, they'll see invitations after login
    const newUserRegistrationLink = `${constants.NEXUS_BASE_URL}/user/creation/individual/register`;

    // For logged-in users - link to view pending invitations
    const pendingInvitationsLink = `${constants.NEXUS_BASE_URL}/user/profile`;

    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>Hello,</p>
        <p>You have been invited by <strong>${escapeHtml(
          inviter_name,
        )}</strong> (${escapeHtml(
          inviterEmail,
        )}) to join the organization "<strong>${escapeHtml(
          entity_title,
        )}</strong>" on AirQo Nexus.</p>
        ${
          group_description
            ? `<div style="padding: 10px; border-left: 3px solid #ccc; margin: 10px 0;"><em>${escapeHtml(
                group_description,
              )}</em></div>`
            : ""
        }
        ${
          userExists
            ? `
              <p>Since you already have an AirQo account, you can accept this invitation directly using the link below:</p>
              <div style="text-align: center; margin: 24px 0;">
                  <a href="${existingUserAcceptLink}" style="display: inline-block; padding: 12px 24px; background-color: #135DFF; color: white; text-decoration: none; border-radius: 6px; font-weight: 600;">Accept Invitation</a>
              </div>
              <p style="margin-top: 16px;">Alternatively, you can view and manage all your pending invitations in your <a href="${pendingInvitationsLink}" style="color: #135DFF;">account dashboard</a>.</p>
            `
            : `
              <p>To join this organization, you'll need to create an AirQo account first. Once you've registered and logged in, you'll be able to view and accept this invitation from your account dashboard.</p>
              <div style="text-align: center; margin: 24px 0;">
                <a href="${newUserRegistrationLink}" style="display: inline-block; padding: 12px 24px; background-color: #135DFF; color: white; text-decoration: none; border-radius: 6px; font-weight: 600;">Create Account</a>
              </div>
              <p style="margin-top: 16px; font-size: 14px; color: #6B7280;">After registering, log in to view your pending invitations in your account dashboard.</p>
            `
        }
        ${
          expires_at
            ? `<p style="font-size: 14px; color: #6B7280; margin-top: 24px;">Please note: This invitation will expire on ${new Date(expires_at).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" })}.</p>`
            : ""
        }
        <p>If you have any questions, please contact the person who invited you.</p>
        <p>Best,<br/>The AirQo Team</p>
      </td>
    </tr>
  `;

    return constants.EMAIL_BODY({ email, content });
  },

  notifyGroupManagerOfJoinRequest: ({
    email,
    contact_name,
    requester_name,
    requester_email,
    entity_title,
    entity_slug,
    request_id,
  }) => {
    // Nexus serves member requests per organization at
    // /org/<organization_slug>/member-requests. Without a slug, fall back to
    // the Nexus home page rather than a route that does not exist.
    const reviewLink = entity_slug
      ? `${constants.NEXUS_BASE_URL}/org/${encodeURIComponent(
          entity_slug,
        )}/member-requests?request_id=${encodeURIComponent(request_id)}`
      : constants.NEXUS_BASE_URL;

    // EMAIL_BODY already opens with "Dear <name>," — no second greeting here.
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p><strong>${escapeHtml(requester_name)}</strong> (${escapeHtml(
          requester_email,
        )}) has requested to join "<strong>${escapeHtml(
          entity_title,
        )}</strong>" on AirQo Nexus.</p>
        <div style="text-align: center; margin: 24px 0;">
          <a href="${reviewLink}" style="display: inline-block; padding: 12px 24px; background-color: #135DFF; color: white; text-decoration: none; border-radius: 6px; font-weight: 600;">Review Request</a>
        </div>
        <p>You can approve or reject this request from your organization's member requests page.</p>
        <p>Best,<br/>The AirQo Team</p>
      </td>
    </tr>
  `;

    return constants.EMAIL_BODY({
      email,
      content,
      name: contact_name,
    });
  },

  notifyAdminsOfNewOrgRequest: ({
    organization_name,
    contact_name,
    contact_email,
  }) => {
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>A new organization request has been submitted:</p>
        <ul>
          <li><strong>Organization Name:</strong> ${escapeHtml(organization_name)}</li>
          <li><strong>Contact Name:</strong> ${escapeHtml(contact_name)}</li>
          <li><strong>Contact Email:</strong> ${escapeHtml(contact_email)}</li>
        </ul>
        <p>Please review and process this request in the admin dashboard.</p>
        <p>You can access the admin dashboard at: ${constants.NEXUS_BASE_URL}/system/org-requests</p>
      </td>
    </tr>
  `;

    return constants.EMAIL_BODY({
      email: constants.SUPPORT_EMAIL || "support@airqo.net",
      content,
    });
  },

  confirmOrgRequestReceived: ({
    organization_name,
    contact_name,
    contact_email,
  }) => {
    const name = contact_name;

    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>Thank you for submitting an organization request for "${escapeHtml(organization_name)}".</p>
        <p>We have received your request and will review it shortly. You will receive another email once your request has been processed.</p>
        <p>If you have any questions, please contact our support team at support@airqo.net.</p>
      </td>
    </tr>
  `;

    return constants.EMAIL_BODY({ email: contact_email, content, name });
  },

  notifyOrgRequestApproved: ({
    organization_name,
    contact_name,
    contact_email,
    login_url,
  }) => {
    const name = contact_name;

    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>Congratulations! Your organization request for "${escapeHtml(organization_name)}" has been approved.</p>
        <p>You can now access your organization dashboard using the following link:</p>
        <p><a href="${login_url}">${login_url}</a></p>
        <p>If you have any questions or need assistance, please contact our support team at support@airqo.net.</p>
      </td>
    </tr>
  `;

    return constants.EMAIL_BODY({ email: contact_email, content, name });
  },

  notifyOrgRequestRejected: ({
    organization_name,
    contact_name,
    contact_email,
    rejection_reason,
  }) => {
    const name = contact_name;

    const content = `
  <tr>
    <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
      <p>We have reviewed your organization request for "${escapeHtml(
        organization_name,
      )}" and regret to inform you that we are unable to approve it at this time.</p>
      ${
        rejection_reason
          ? `<p><strong>Reason:</strong> ${escapeHtml(rejection_reason)}</p>`
          : ""
      }
      <p>If you have any questions or would like to submit a revised request, please contact our support team at support@airqo.net.</p>
    </td>
  </tr>
  `;

    return constants.EMAIL_BODY({ email: contact_email, content, name });
  },
  notifyOrgRequestApprovedWithOnboarding: ({
    organization_name,
    contact_name,
    contact_email,
    onboarding_url,
    organization_slug,
  }) => {
    const name = contact_name;

    const content = `
  <tr>
    <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
      <p>🎉 <strong>Congratulations!</strong> Your organization request for "${escapeHtml(organization_name)}" has been approved.</p>
      
      <div style="padding: 16px; background-color: #f8f9fa; border-radius: 8px; border-left: 4px solid #28a745; margin: 20px 0;">
        <h3 style="color: #28a745; margin-top: 0;">Next Steps - Complete Your Account Setup</h3>
        <p style="margin-bottom: 8px;">To get started with your AirQo organization account, please complete the following steps:</p>
        <ol style="margin: 12px 0; padding-left: 20px;">
          <li><strong>Set up your password</strong> - Create a secure password for your account</li>
          <li><strong>Verify your account</strong> - Confirm your email address</li>
          <li><strong>Access your dashboard</strong> - Start managing your air quality data</li>
        </ol>
      </div>
      
      <div style="text-align: center; margin: 24px 0;">
        <a href="${onboarding_url}" 
           style="display: inline-block; padding: 12px 24px; background-color: #135DFF; color: white; text-decoration: none; border-radius: 6px; font-weight: 600;">
          Complete Account Setup
        </a>
      </div>
      
      <div style="padding: 12px; background-color: #fff3cd; border-radius: 6px; border-left: 4px solid #ffc107; margin: 16px 0;">
        <p style="margin: 0; font-size: 14px; color: #856404;">
          <strong>⏰ Important:</strong> This setup link will expire in 7 days. Please complete your account setup soon to ensure uninterrupted access.
        </p>
      </div>
      
      <p><strong>What you'll get access to:</strong></p>
      <ul>
        <li>Real-time air quality data dashboard</li>
        <li>Historical data analysis and reporting</li>
        <li>API access for custom integrations</li>
        <li>User management for your organization</li>
      </ul>
      
      <p>If you have any questions or need assistance during setup, please contact our support team at <a href="mailto:support@airqo.net">support@airqo.net</a>.</p>
      
      <p>Welcome to the AirQo community!</p>
    </td>
  </tr>
`;

    return constants.EMAIL_BODY({ email: contact_email, content, name });
  },

  onboardingAccountSetup: ({
    organization_name,
    contact_name,
    contact_email,
    setup_url,
  }) => {
    const name = contact_name;

    const content = `
  <tr>
    <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
      <p>Welcome to AirQo, ${contact_name}!</p>
      
      <p>Your organization "${organization_name}" has been set up successfully. To complete your account activation, please set up your password by clicking the link below:</p>
      
      <div style="text-align: center; margin: 24px 0;">
        <a href="${setup_url}" 
           style="display: inline-block; padding: 12px 24px; background-color: #135DFF; color: white; text-decoration: none; border-radius: 6px; font-weight: 600;">
          Set Up Your Password
        </a>
      </div>
      
      <p>This link will expire in 7 days for security reasons. If you need a new setup link, please contact support.</p>
      
      <div style="padding: 12px; background-color: #f8f9fa; border-radius: 6px; border-left: 4px solid #135DFF; margin: 16px 0;">
        <p style="margin: 0; font-size: 14px; color: #6c757d;">
          <strong>Security Note:</strong> For your protection, this email contains a secure one-time setup link. 
          Do not share this link with anyone else.
        </p>
      </div>
      
      <p>If you didn't request this account setup, please ignore this email or contact our support team.</p>
    </td>
  </tr>
`;

    return constants.EMAIL_BODY({ email: contact_email, content, name });
  },

  onboardingCompleted: ({
    organization_name,
    contact_name,
    contact_email,
    login_url,
  }) => {
    const name = contact_name;

    const content = `
  <tr>
    <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
      <p>🎉 <strong>Account Setup Complete!</strong></p>
      
      <p>Congratulations ${contact_name}! You have successfully completed the setup for your AirQo organization account for "${organization_name}".</p>
      
      <p>You can now access your dashboard and start exploring air quality data:</p>
      
      <div style="text-align: center; margin: 24px 0;">
        <a href="${login_url}" 
           style="display: inline-block; padding: 12px 24px; background-color: #28a745; color: white; text-decoration: none; border-radius: 6px; font-weight: 600;">
          Access Your Dashboard
        </a>
      </div>
      
      <div style="padding: 16px; background-color: #f8f9fa; border-radius: 8px; margin: 20px 0;">
        <h4 style="color: #135DFF; margin-top: 0;">Getting Started Resources:</h4>
        <ul style="margin: 8px 0; padding-left: 20px;">
          <li><a href="https://docs.airqo.net/airqo-platform/">User Guide</a> - Learn how to navigate the platform</li>
          <li><a href="https://docs.airqo.net/airqo-rest-api-documentation/">API Documentation</a> - For developers and integrations</li>
          <li><a href="https://docs.airqo.net/airqo-terms-and-conditions/HxYx3ysdA6k0ng6YJkU3/">Terms and Conditions</a> - Important usage guidelines</li>
        </ul>
      </div>
      
      <p>If you need any assistance or have questions, please don't hesitate to contact our support team at <a href="mailto:support@airqo.net">support@airqo.net</a>.</p>
      
      <p>Thank you for joining AirQo. Together, we're working towards cleaner air for everyone!</p>
    </td>
  </tr>
`;

    return constants.EMAIL_BODY({ email: contact_email, content, name });
  },
  inactiveAccount: ({ firstName, email }) => {
    const name = firstName;
    const content = ` <tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                    We've missed you on AirQo!
                                    <br />
                                    It's been a while since you last logged in. There are new features and updated air quality data waiting for you.
                                    <br /><br />
                                    Come back and see what's new.
                                    <br /><br />
                                    <a href="${constants.LOGIN_PAGE}" target="_blank">
                                        <div
                                            style="width: 20%; height: 100%; padding-left: 32px; padding-right: 32px; padding-top: 16px; padding-bottom: 16px; background: #135DFF; border-radius: 1px; justify-content: center; align-items: center; gap: 10px; display: inline-flex">
                                            <div
                                                style="text-align: center; color: white; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word">
                                                Log In
                                            </div>
                                        </div>
                                    </a>
                                    <br /><br />
                                    We look forward to seeing you again.
                                    <br />
                                </td>
                            </tr>`;
    return constants.EMAIL_BODY({ email, content, name });
  },
  accountDeletionConfirmation: ({ firstName, email, token, tenant }) => {
    const name = firstName;
    const url = `${constants.NEXUS_BASE_URL}/user/delete/confirm/${token}?tenant=${tenant}`;
    const content = ` <tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                    We have received a request to delete your AirQo account.
                                    <br /><br />
                                    <strong>This action is irreversible and will permanently delete all your data.</strong>
                                    <br /><br />
                                    To confirm that you want to permanently delete your account, please click the button below. This link is valid for 1 hour.
                                    <br /><br />
                                    <a href="${url}" target="_blank">
                                        <div
                                            style="width: 30%; height: 100%; padding-left: 32px; padding-right: 32px; padding-top: 16px; padding-bottom: 16px; background: #D92D20; border-radius: 1px; justify-content: center; align-items: center; gap: 10px; display: inline-flex">
                                            <div
                                                style="text-align: center; color: white; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word">
                                                Confirm Account Deletion
                                            </div>
                                        </div>
                                    </a>
                                    <br /><br />
                                    If you did not request this, you can safely ignore this email. Your account will not be deleted.
                                    <br />
                                </td>
                            </tr>`;
    return constants.EMAIL_BODY({ email, content, name });
  },
  accountDeletionSuccess: ({ firstName, email }) => {
    const name = firstName;
    const content = ` <tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                    Your AirQo account has been successfully deleted.
                                    <br /><br />
                                    All your data has been permanently removed from our systems. We're sorry to see you go.
                                    <br /><br />
                                    If you have any feedback, we'd love to hear it.
                                    <br />
                                </td>
                            </tr>`;
    return constants.EMAIL_BODY({ email, content, name });
  },
  accountScheduledForDeletion: ({ firstName, email, deletionDate }) => {
    const name = firstName;
    const content = ` <tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                    We noticed that your AirQo account has been inactive for over a year.
                                    <br /><br />
                                    To keep our platform clean and secure, inactive accounts are periodically removed. Your account is scheduled for permanent deletion on <strong>${deletionDate}</strong>.
                                    <br /><br />
                                    <strong>If you'd like to keep your account, simply log in before that date — no other action is needed.</strong>
                                    <br /><br />
                                    <a href="${constants.LOGIN_PAGE}" target="_blank">
                                        <div
                                            style="width: 20%; height: 100%; padding-left: 32px; padding-right: 32px; padding-top: 16px; padding-bottom: 16px; background: #135DFF; border-radius: 1px; justify-content: center; align-items: center; gap: 10px; display: inline-flex">
                                            <div
                                                style="text-align: center; color: white; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word">
                                                Log In to Keep My Account
                                            </div>
                                        </div>
                                    </a>
                                    <br /><br />
                                    If you no longer need your account, you can safely ignore this email.
                                    <br />
                                </td>
                            </tr>`;
    return constants.EMAIL_BODY({ email, content, name });
  },
  accountDeletionFinalReminder: ({ firstName, email, deletionDate, reminderDays }) => {
    const name = firstName;
    const content = ` <tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                    <strong>This is a final reminder.</strong> Your AirQo account is scheduled for permanent deletion on <strong>${deletionDate}</strong> — that's in ${reminderDays} day${reminderDays === 1 ? "" : "s"}.
                                    <br /><br />
                                    Once deleted, your account and all associated data cannot be recovered.
                                    <br /><br />
                                    <strong>Log in now to cancel the deletion and keep your account active.</strong>
                                    <br /><br />
                                    <a href="${constants.LOGIN_PAGE}" target="_blank">
                                        <div
                                            style="width: 20%; height: 100%; padding-left: 32px; padding-right: 32px; padding-top: 16px; padding-bottom: 16px; background: #D92D20; border-radius: 1px; justify-content: center; align-items: center; gap: 10px; display: inline-flex">
                                            <div
                                                style="text-align: center; color: white; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word">
                                                Log In to Cancel Deletion
                                            </div>
                                        </div>
                                    </a>
                                    <br /><br />
                                    If you no longer need your account, no action is required.
                                    <br />
                                </td>
                            </tr>`;
    return constants.EMAIL_BODY({ email, content, name });
  },
  mobileAccountDeletionCode: ({ firstName, email, token }) => {
    const name = firstName;
    const content = ` <tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                    We have received a request to delete your AirQo account.
                                    <br /><br />
                                    <strong>This action is irreversible and will permanently delete all your data.</strong>
                                    <br /><br />
                                    To confirm, please enter the following code in the AirQo mobile app. This code is valid for 1 hour.
                                    <br /><br />
                                    <h1 style="font-size: 36px; font-weight: bold; margin: 20px 0; color: #D92D20; text-align: center;">${token}</h1>
                                    <br />
                                    If you did not request this, you can safely ignore this email. Your account will not be deleted.
                                    <br />
                                </td>
                            </tr>`;
    return constants.EMAIL_BODY({ email, content, name });
  },
  requestRejected: ({
    firstName = "User",
    email = "",
    entity_title = "",
    requestType = "organization",
  } = {}) => {
    const name = firstName;
    const content = ` <tr>
                                <td>
                                    <p>Hi ${name},</p>
                                    <p>Thank you for your interest in joining the "${entity_title}" ${requestType} on AirQo.</p>
                                    <p>After careful consideration, we are unable to approve your access request at this time.</p>
                                    <p>If you believe this is a mistake or have any questions, please contact the administrator of the ${requestType} or reach out to our support team at <a href="mailto:support@airqo.net">support@airqo.net</a>.</p>
                                    <br>
                                    <p>Thank you for your understanding.</p>
                                    <p>--The AirQo Team</p>
                                </td>
                            </tr>`;
    return constants.EMAIL_BODY({ email, content, name });
  },
  botAlert: ({
    recipients,
    ip,
    interval,
    occurrences,
    prefix,
    prefixBotCount,
  }) => {
    const content = `
        <tr>
            <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                <p>An automated system has detected bot-like activity and taken action.</p>
                <h3>Details:</h3>
                <ul>
                  <li><strong>IP Address:</strong> ${escapeHtml(String(ip))}</li>
                  <li><strong>Detected Interval:</strong> Approximately ${escapeHtml(
                    String(interval),
                  )} minutes</li>
                  <li><strong>Pattern Occurrences:</strong> ${escapeHtml(
                    String(occurrences),
                  )} times</li>
                  <li><strong>Action Taken:</strong> The IP address has been automatically blacklisted.</li>
                </ul>
                <h3>Prefix Analysis:</h3>
                <ul>
                  <li><strong>IP Prefix:</strong> ${escapeHtml(String(prefix))}.*.*</li>
                  <li><strong>Bots from this Prefix:</strong> ${escapeHtml(
                    String(prefixBotCount),
                  )}</li>
                  <li><strong>Prefix Action:</strong> ${
                    prefixBotCount >= 3
                      ? `The entire prefix ${escapeHtml(String(prefix))}.*.* has been blacklisted.`
                      : "Prefix is being monitored."
                  }</li>
                </ul>
                <p>No immediate action is required, but this information is provided for your awareness.</p>
            </td>
        </tr>`;
    return constants.EMAIL_BODY({
      email: constants.SUPPORT_EMAIL,
      content,
      name: "Admin",
    });
  },
  compromiseSummary: ({ email, compromiseDetails, count }) => {
    const name = "AirQo User";
    const today = new Date().toLocaleDateString("en-US", {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
    });

    const safeDetails = Array.isArray(compromiseDetails)
      ? compromiseDetails
      : [];

    const uniqueCompromises = [
      ...new Map(
        safeDetails.map((item) => [`${item.ip}-${item.tokenSuffix}`, item]),
      ).values(),
    ];

    const MAX_LISTED = 20;
    const unlisted = uniqueCompromises.length - MAX_LISTED;
    const detailsHtml = uniqueCompromises
      .slice(0, MAX_LISTED)
      .map((c) => {
        const rawTimestamp = c.timestamp;
        let formattedTime = "Unknown time";
        if (
          rawTimestamp !== null &&
          rawTimestamp !== undefined &&
          rawTimestamp !== ""
        ) {
          const d = new Date(rawTimestamp);
          if (!isNaN(d.getTime())) {
            formattedTime = d.toLocaleString();
          }
        }

        return `
    <li style="margin-bottom: 8px;">
      Token ending in <strong>...${escapeHtml(c.tokenSuffix || "XXXX")}</strong>
      accessed from IP: <strong>${escapeHtml(c.ip || "N/A")}</strong>
      at ${formattedTime}
    </li>`;
      })
      .concat(unlisted > 0 ? [`<li>and ${unlisted} more</li>`] : [])
      .join("");

    // A token seen from several different IPs in one week almost always means
    // the caller's outbound IP changes per run (serverless, autoscaling, no
    // static IP), so allowlisting a single IP from this email won't stick.
    const ipsPerToken = uniqueCompromises.reduce((acc, c) => {
      const key = c.tokenSuffix || "XXXX";
      if (!acc.has(key)) acc.set(key, new Set());
      acc.get(key).add(c.ip);
      return acc;
    }, new Map());
    const rotatingTokens = [...ipsPerToken.entries()].filter(
      ([, ips]) => ips.size > 1,
    );
    const rotatingIpsHtml =
      rotatingTokens.length > 0
        ? `
        <p style="background: #FFFAEB; border-left: 4px solid #F79009; padding: 12px;">
          <strong>Your outbound IP address appears to change.</strong>
          ${rotatingTokens
            .map(
              ([suffix, ips]) =>
                `Token ending in <strong>...${escapeHtml(suffix)}</strong> was used from ${ips.size} different IP addresses.`,
            )
            .join(" ")}
          Allowlisting one of these addresses will not cover the next run. Give your
          server a static outbound IP (for example an Elastic IP or NAT gateway) and
          allowlist that address instead.
        </p>`
        : "";

    const troubleshootingUrl = escapeHtml(
      constants.API_ACCESS_TROUBLESHOOTING_URL ||
        "https://platform.airqo.net/docs/api/reference/blocked-requests/",
    );

    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <h3 style="color: #D92D20;">Security Alert Summary — ${today}</h3>
        <p>
          We detected <strong>${count}</strong> potential security event(s) involving your
          AirQo API token(s) since your last summary. We send this at most once a week. Below are
          <strong>${uniqueCompromises.length}</strong> unique token–IP combination(s) after
          deduplicating repeated activity from the same token and IP. Requests from the IP
          addresses listed below are being blocked by our security system, unless you add
          them to your API client's IP addresses.
        </p>

        <h4>Events Detected:</h4>
        <ul style="padding-left: 20px;">
          ${detailsHtml}
        </ul>
        ${rotatingIpsHtml}

        <h4>Why am I seeing this?</h4>
        <p>
          Our system flags API requests from IP addresses that weren't previously associated
          with your token. <strong>If you use a serverless platform (e.g. AWS Lambda, Google
          Cloud Run, Vercel) or any setup with dynamic outbound IPs, this is expected
          behavior</strong> — each invocation may originate from a different IP, triggering
          this alert even for legitimate traffic.
        </p>

        <h4>Recommended Actions:</h4>
        <ul style="padding-left: 20px;">
          <li style="margin-bottom: 8px;">
            <strong>Allowlist your IP (recommended for static IPs):</strong> If your
            infrastructure uses a fixed outbound IP, open <em>Profile → API</em> on the AirQo
            platform, edit the API client that owns this token, and add the exact public IP
            under <em>IP Addresses</em>. Requests from that IP using this client's tokens
            are then allowed and no longer trigger these alerts. To confirm the IP, run
            <code>curl https://ifconfig.me</code> from the server that calls the API.
          </li>
          <li style="margin-bottom: 8px;">
            <strong>Use a fixed egress proxy (recommended for dynamic IPs):</strong> Route
            your API calls through a NAT gateway or egress proxy with a stable IP so our
            system can reliably identify your traffic.
          </li>
          <li style="margin-bottom: 8px;">
            <strong>Rotate your token if compromised:</strong> If you do not recognise this
            activity and suspect your token has been stolen, generate a new token immediately
            from the AirQo platform.
          </li>
        </ul>

        <h4>Protecting Your Token in Client-Facing Applications:</h4>
        <p>
          A common cause of token compromise is embedding API tokens directly in
          browser-side code or public-facing applications. Web scrapers and automated
          tools routinely scan websites, JavaScript bundles, and browser network
          requests to harvest exposed credentials.
        </p>
        <ul style="padding-left: 20px;">
          <li style="margin-bottom: 8px;">
            <strong>Never embed your token in frontend code:</strong> API tokens placed
            in JavaScript files, HTML source, or environment variables bundled into a
            web app are visible to anyone who opens browser DevTools or inspects network
            traffic. Always keep your token server-side.
          </li>
          <li style="margin-bottom: 8px;">
            <strong>Use a backend proxy:</strong> If your website or mobile app needs
            AirQo data, route requests through your own backend server. Your server
            holds the token and proxies the response — the token is never sent to the
            browser.
          </li>
          <li style="margin-bottom: 8px;">
            <strong>Audit your public repositories:</strong> Search your GitHub, GitLab,
            or Bitbucket repositories for your token string. If it has ever been
            committed, treat it as compromised and rotate it immediately, even if the
            commit has since been deleted.
          </li>
          <li style="margin-bottom: 8px;">
            <strong>Check your browser network tab:</strong> Open DevTools → Network on
            your own application and filter requests to <em>${escapeHtml((constants.NEXUS_BASE_URL || "https://nexus.airqo.net").replace(/^https?:\/\//, ""))}</em>.
            If you can see your token in a request URL or header, it is also visible to
            scrapers — move those calls to your backend.
          </li>
        </ul>

        <p>
          <strong>Still blocked after allowlisting?</strong> Your token may have been
          automatically suspended. Step-by-step instructions are in our guide:
          <a href="${troubleshootingUrl}" style="color: #135DFF;">Troubleshooting blocked API requests</a>.
        </p>

        <p>
          If you have questions or need help configuring your IP addresses, please contact
          our support team — we're happy to assist.
        </p>
      </td>
    </tr>
  `;

    return constants.EMAIL_BODY({ email, content, name });
  },
  clientActivationRequestAdmin: ({
    client_id = "",
    clientName = "",
    name = "",
    email: userEmail = "",
    requestNumber,
    signals,
  } = {}) => {
    const requestNumberRow = Number.isInteger(requestNumber)
      ? `<p><strong>Request number:</strong> ${requestNumber}</p>`
      : "";
    const signalsBlock = activationSignalsBlock(signals);
    const clientLabel = clientName
      ? `<strong>${escapeHtml(clientName)}</strong> (ID: <strong>${escapeHtml(String(client_id))}</strong>)`
      : `ID: <strong>${escapeHtml(String(client_id))}</strong>`;
    const content = `<tr>
    <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>A new AirQo API Client Activation Request has been submitted.</p>
        <p>Client: ${clientLabel}</p>
        <p><strong>Requested by:</strong> ${escapeHtml(name)} (${escapeHtml(userEmail)})</p>
        ${requestNumberRow}
        ${signalsBlock}
        <p>Please review and take action on this request via the admin clients management page:</p>
        <div style="text-align: center; margin: 24px 0;">
            <a href="${constants.NEXUS_BASE_URL}/system/clients"
               style="display: inline-block; padding: 12px 24px; background-color: #135DFF; color: white; text-decoration: none; border-radius: 6px; font-weight: 600;">
                Manage API Clients
            </a>
        </div>
        <p style="font-size: 14px; color: #6c757d;">
            Direct link: <a href="${constants.NEXUS_BASE_URL}/system/clients">${constants.NEXUS_BASE_URL}/system/clients</a>
        </p>
    </td>
  </tr>`;
    return constants.EMAIL_BODY({ email: userEmail, content, name: "Admin" });
  },

  // ── Sensor manufacturer (network) creation request emails ──────────────────
  //
  // Terminology: internally "networks"; in all user-facing copy "sensor manufacturers".
  //
  // Four emails in the workflow:
  //   1. notifyAdminOfSensorManufacturerRequest  → sent to the AirQo admin
  //   2. confirmSensorManufacturerRequestReceived → sent to the requester
  //   3. notifySensorManufacturerRequestApproved  → sent to the requester on approval
  //   4. notifySensorManufacturerRequestDenied    → sent to the requester on denial

  notifyAdminOfSensorManufacturerRequest: ({
    requester_name,
    requester_email,
    net_name,
    net_email,
    net_website,
    net_category,
    net_description,
  }) => {
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>A new sensor manufacturer onboarding request has been submitted and is awaiting your review.</p>
        <table style="width: 100%; border-collapse: collapse; margin: 12px 0;">
          <tr>
            <td style="padding: 6px 0; font-weight: 600; width: 40%;">Sensor Manufacturer Name:</td>
            <td style="padding: 6px 0;">${escapeHtml(net_name)}</td>
          </tr>
          <tr>
            <td style="padding: 6px 0; font-weight: 600;">Contact Email:</td>
            <td style="padding: 6px 0;">${escapeHtml(net_email)}</td>
          </tr>
          ${net_website ? `<tr><td style="padding: 6px 0; font-weight: 600;">Website:</td><td style="padding: 6px 0;">${escapeHtml(net_website)}</td></tr>` : ""}
          ${net_category ? `<tr><td style="padding: 6px 0; font-weight: 600;">Category:</td><td style="padding: 6px 0;">${escapeHtml(net_category)}</td></tr>` : ""}
          ${net_description ? `<tr><td style="padding: 6px 0; font-weight: 600;">Description:</td><td style="padding: 6px 0;">${escapeHtml(net_description)}</td></tr>` : ""}
          <tr>
            <td style="padding: 6px 0; font-weight: 600;">Submitted By:</td>
            <td style="padding: 6px 0;">${escapeHtml(requester_name)} (${escapeHtml(requester_email)})</td>
          </tr>
        </table>
        <p>Please review and process this request in the admin dashboard.</p>
      </td>
    </tr>
  `;

    return constants.EMAIL_BODY({
      email: constants.SUPPORT_EMAIL || "support@airqo.net",
      content,
    });
  },

  confirmSensorManufacturerRequestReceived: ({
    requester_name,
    requester_email,
    net_name,
  }) => {
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>Thank you for submitting a request to onboard <strong>${escapeHtml(net_name)}</strong> as a sensor manufacturer on the AirQo platform.</p>
        <p>We have received your request and our team will review it shortly. You will receive a follow-up email once your request has been processed.</p>
        <p>If you have any questions in the meantime, please contact our support team at <a href="mailto:support@airqo.net">support@airqo.net</a>.</p>
        <p>Thank you for contributing to cleaner air across Africa.</p>
      </td>
    </tr>
  `;

    return constants.EMAIL_BODY({
      email: requester_email,
      content,
      name: requester_name,
    });
  },

  notifySensorManufacturerRequestApproved: ({
    requester_name,
    requester_email,
    net_name,
  }) => {
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>Great news! Your request to onboard <strong>${escapeHtml(net_name)}</strong> as a sensor manufacturer on the AirQo platform has been <strong>approved</strong>.</p>
        <p>The sensor manufacturer profile has been created and is now available in the AirQo system. Our team will be in touch to guide you through the next steps of the integration process.</p>
        <p>If you have any questions, please contact our support team at <a href="mailto:support@airqo.net">support@airqo.net</a>.</p>
        <p>Welcome to the AirQo network!</p>
      </td>
    </tr>
  `;

    return constants.EMAIL_BODY({
      email: requester_email,
      content,
      name: requester_name,
    });
  },

  notifySensorManufacturerRequestDenied: ({
    requester_name,
    requester_email,
    net_name,
    reviewer_notes,
  }) => {
    const notesRow = reviewer_notes
      ? `<p><strong>Reason:</strong> ${escapeHtml(reviewer_notes)}</p>`
      : "";

    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>Thank you for your interest in partnering with AirQo as a sensor manufacturer.</p>
        <p>After careful review, we regret to inform you that your request to onboard <strong>${escapeHtml(net_name)}</strong> has not been approved at this time.</p>
        ${notesRow}
        <p>If you believe this decision was made in error, or if you would like to provide additional information, please contact us at <a href="mailto:support@airqo.net">support@airqo.net</a>.</p>
        <p>We appreciate your interest in the AirQo network and encourage you to reach out if your circumstances change.</p>
      </td>
    </tr>
  `;

    return constants.EMAIL_BODY({
      email: requester_email,
      content,
      name: requester_name,
    });
  },

  // Sent to all group members and the manager when an admin changes group status.
  // Deactivation (INACTIVE/SUSPENDED/ARCHIVED) always triggers this regardless
  // of the notify_members flag. Activation also sends to the manager.
  groupStatusChanged: ({ organization_name, contact_name, new_status, reason, email = "" }) => {
    const statusLabel =
      {
        ACTIVE: "Active",
        INACTIVE: "Inactive",
        SUSPENDED: "Suspended",
        ARCHIVED: "Archived",
        MAINTENANCE: "Under Maintenance",
      }[new_status] || new_status;

    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>The status of your organisation <strong>${escapeHtml(organization_name)}</strong> has been updated to <strong>${escapeHtml(statusLabel)}</strong>.</p>
        ${reason ? `<p><strong>Reason:</strong> ${escapeHtml(reason)}</p>` : ""}
        <p>If you have any questions, please contact our support team at support@airqo.net.</p>
      </td>
    </tr>
  `;

    return constants.EMAIL_BODY({ email, content, name: contact_name });
  },

  feedbackConfirmation: ({ email, subject }) => {
    const escapedSubject = escapeHtml(subject || "your feedback");
    const content = `<tr>
                                <td
                                    style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
                                    <p>Thank you for reaching out to us!</p>
                                    <p>We have successfully received your feedback regarding <strong>${escapedSubject}</strong> and our team will review it shortly.</p>
                                    <p>We appreciate you taking the time to share your thoughts — your input helps us improve AirQo for everyone.</p>
                                    <p>If your feedback requires a response, a member of our team will get back to you as soon as possible.</p>
                                    <p>Thank you for being part of the AirQo community.</p>
                                </td>
                            </tr>`;
    return constants.EMAIL_BODY({ email, content, name: "" });
  },

  feedbackStatusUpdate: ({ email, subject, oldStatus, newStatus }) => {
    const escapedSubject = escapeHtml(subject || "your feedback");
    const statusLabel = {
      reviewed: "Under Review",
      resolved: "Resolved",
      archived: "Archived",
    }[newStatus] || escapeHtml(newStatus);

    const statusMessages = {
      reviewed: "Our team has picked up your feedback and it is now under review. We will follow up if further information is needed.",
      resolved: "We are pleased to let you know that your feedback has been resolved. Thank you for helping us improve AirQo.",
      archived: "Your feedback has been archived. While we may not implement every suggestion, we genuinely appreciate you taking the time to share it.",
    };
    const bodyText = statusMessages[newStatus] || `The status of your feedback has been updated to <strong>${statusLabel}</strong>.`;

    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>We have an update on your feedback: <strong>${escapedSubject}</strong>.</p>
        <p>${bodyText}</p>
        <p>If you have any questions, feel free to reply to this email or contact us at support@airqo.net.</p>
        <p>Thank you for being part of the AirQo community.</p>
      </td>
    </tr>`;
    return constants.EMAIL_BODY({ email, content, name: "" });
  },

  feedbackAdminReply: ({ email, subject, replyMessage }) => {
    const escapedSubject = escapeHtml(subject || "your feedback");
    // replyMessage comes from the admin's rich text editor and may contain
    // HTML formatting tags — sanitize to strip dangerous content while
    // preserving intended formatting (bold, italics, lists, etc.).
    const safeReply = sanitizeHtml(replyMessage || "");
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>Our team has responded to your feedback: <strong>${escapedSubject}</strong>.</p>
        <div style="background:#f9f9f9;border-left:4px solid #145DFF;padding:12px 16px;margin:16px 0;border-radius:4px;">
          ${safeReply}
        </div>
        <p>If you have any follow-up questions, please do not hesitate to reach out at support@airqo.net.</p>
        <p>Thank you for helping us improve AirQo.</p>
      </td>
    </tr>`;
    return constants.EMAIL_BODY({ email, content, name: "" });
  },

  feedbackAssigned: ({ email, name, subject, feedbackId }) => {
    const escapedSubject = escapeHtml(subject || "a feedback item");
    const escapedName = escapeHtml(name || "Team member");
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>Hi ${escapedName},</p>
        <p>A feedback item has been assigned to you: <strong>${escapedSubject}</strong>.</p>
        <p>Please review it in the AirQo Nexus admin panel and take appropriate action.</p>
        <p>If you have any questions, contact your team lead or reply to this email.</p>
      </td>
    </tr>`;
    // Pass name: "" — EMAIL_BODY adds its own greeting from the name param,
    // and the content already includes "Hi ${escapedName}". Passing the name
    // a second time would produce a duplicate greeting in the rendered email.
    return constants.EMAIL_BODY({ email, content, name: "" });
  },

  feedbackWatcherNotification: ({ email, name, subject, event, detail }) => {
    const escapedSubject = escapeHtml(subject || "a feedback item");
    const escapedName = escapeHtml(name || "");
    const eventMessages = {
      status_changed: `<p>The status of the feedback item has been updated. ${escapeHtml(detail || "")}</p>`,
      // reply_added body contains a block-level element — do NOT wrap in <p>
      // as that produces invalid HTML (<p><div>…</div></p>) which email clients
      // may mangle. The div is placed as a sibling block instead.
      // detail is HTML from a rich text editor — sanitize, not escape.
      reply_added: `<p>A new reply has been posted on the feedback item.</p><div style="background:#f9f9f9;border-left:4px solid #145DFF;padding:12px 16px;margin:12px 0;border-radius:4px;">${sanitizeHtml(detail || "")}</div>`,
    };
    const body = eventMessages[event] || `<p>${escapeHtml(detail || "An update is available on the feedback item.")}</p>`;
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        ${escapedName ? `<p>Hi ${escapedName},</p>` : ""}
        <p>There is an update on a feedback item you are watching: <strong>${escapedSubject}</strong>.</p>
        ${body}
        <p>You are receiving this because you are a watcher on this feedback item. To stop receiving notifications, ask an admin to remove you.</p>
      </td>
    </tr>`;
    // Pass name: "" — same duplicate-greeting reason as feedbackAssigned above.
    return constants.EMAIL_BODY({ email, content, name: "" });
  },

  feedbackWeeklyDigest: ({ count, items }) => {
    const rowsHtml = items
      .map((item) => {
        const age = Math.floor(
          (Date.now() - new Date(item.createdAt).getTime()) / (1000 * 60 * 60 * 24),
        );
        const categoryLabel = escapeHtml(item.category || "general");
        const subject = escapeHtml(item.subject || "(no subject)");
        const email = escapeHtml(item.email || "");
        const reminders = item.reminderCount || 0;
        return `<tr>
          <td style="padding:8px 12px;border-bottom:1px solid #eee;font-size:14px;">${subject}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #eee;font-size:14px;">${email}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #eee;font-size:14px;text-transform:capitalize;">${categoryLabel}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #eee;font-size:14px;">${age}d ago${reminders > 0 ? ` (reminded ${reminders}×)` : ""}</td>
        </tr>`;
      })
      .join("");

    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>This is your weekly summary of <strong>${count}</strong> actionable feedback item${count !== 1 ? "s" : ""} that have not yet been attended to.</p>
        <table style="width:100%;border-collapse:collapse;margin:16px 0;">
          <thead>
            <tr style="background:#f5f5f5;">
              <th style="padding:8px 12px;text-align:left;font-size:13px;color:#667085;">Subject</th>
              <th style="padding:8px 12px;text-align:left;font-size:13px;color:#667085;">Submitter</th>
              <th style="padding:8px 12px;text-align:left;font-size:13px;color:#667085;">Category</th>
              <th style="padding:8px 12px;text-align:left;font-size:13px;color:#667085;">Age</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        <p>Please review and update the status of these items in the AirQo Nexus admin panel.</p>
      </td>
    </tr>`;
    // Use SUPPORT_EMAIL so the footer renders "This email was sent to <address>"
    // correctly rather than leaving the address blank.
    return constants.EMAIL_BODY({ email: constants.SUPPORT_EMAIL || "", content, name: "AirQo Support Team" });
  },

  // ===== BILLING =====
  // Amounts and dates arrive pre-formatted from the billing util.
  invoiceIssued: ({
    email = "",
    customer_name,
    document_label,
    invoice_number,
    total,
    amount_due,
    due_date,
    due_label,
    subject,
    message,
  }) => {
    const row = (label, value) =>
      value
        ? `<tr><td style="padding:6px 12px 6px 0;color:#667085;font-size:14px;">${escapeHtml(label)}</td><td style="padding:6px 0;font-size:14px;font-weight:600;color:#101828;">${escapeHtml(value)}</td></tr>`
        : "";
    const personal = message
      ? `<p style="white-space:pre-line;">${escapeHtml(message)}</p>`
      : "";
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>Please find attached ${escapeHtml(document_label)} <strong>${escapeHtml(invoice_number)}</strong> for your records.</p>
        ${personal}
        <table style="border-collapse:collapse;margin:12px 0 16px;">
          ${row("Bill to", customer_name)}
          ${row(document_label === "pro forma invoice" ? "Pro forma" : "Invoice", invoice_number)}
          ${row("Subject", subject)}
          ${row("Total", total)}
          ${row("Amount due", amount_due)}
          ${row(due_label, due_date)}
        </table>
        <p>Payment details are included in the attached document. If you have any questions, reply to this email or contact us at ${escapeHtml(constants.SUPPORT_EMAIL || "support@airqo.net")}.</p>
        <p>Thanks,<br/>The AirQo Team</p>
      </td>
    </tr>`;
    return constants.EMAIL_BODY({ email, content, name: "" });
  },

  paymentReceipt: ({
    email = "",
    customer_name,
    receipt_number,
    invoice_number,
    amount,
    paid_at,
    method,
    reference,
    balance,
  }) => {
    const row = (label, value) =>
      value
        ? `<tr><td style="padding:6px 12px 6px 0;color:#667085;font-size:14px;">${escapeHtml(label)}</td><td style="padding:6px 0;font-size:14px;font-weight:600;color:#101828;">${escapeHtml(value)}</td></tr>`
        : "";
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>We received your payment. Thanks for your business!</p>
        <table style="border-collapse:collapse;margin:12px 0 16px;">
          ${row("Received from", customer_name)}
          ${row("Amount paid", amount)}
          ${row("Invoice", invoice_number)}
          ${row("Receipt number", receipt_number)}
          ${row("Payment method", method)}
          ${row("Transaction reference", reference)}
          ${row("Date", paid_at)}
          ${row("Balance remaining", balance)}
        </table>
        <p>Your receipt is attached. If you have any questions, contact us at ${escapeHtml(constants.SUPPORT_EMAIL || "support@airqo.net")}.</p>
        <p>Thanks,<br/>The AirQo Team</p>
      </td>
    </tr>`;
    return constants.EMAIL_BODY({ email, content, name: "" });
  },

  invoiceReminder: ({
    email = "",
    customer_name,
    invoice_number,
    amount_due,
    due_date,
    days,
    overdue,
  }) => {
    const when = overdue
      ? `was due on <strong>${escapeHtml(due_date)}</strong> and is now ${days} day${days === 1 ? "" : "s"} overdue`
      : `is due on <strong>${escapeHtml(due_date)}</strong> (in ${days} day${days === 1 ? "" : "s"})`;
    const content = `
    <tr>
      <td style="color: #344054; font-size: 16px; font-family: Inter; font-weight: 400; line-height: 24px; word-wrap: break-word;">
        <p>This is a friendly reminder that invoice <strong>${escapeHtml(invoice_number)}</strong> for ${escapeHtml(customer_name || "your organisation")} ${when}.</p>
        <p>Amount due: <strong>${escapeHtml(amount_due)}</strong></p>
        <p>The invoice is attached again for convenience, with payment details. If you have already paid, please disregard this message or reply with your payment reference so we can match it.</p>
        <p>Thanks,<br/>The AirQo Team</p>
      </td>
    </tr>`;
    return constants.EMAIL_BODY({ email, content, name: "" });
  },
};
