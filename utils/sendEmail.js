// const nodemailer = require("nodemailer");
// const dotenv = require("dotenv");

// dotenv.config({ path: "./config.env" });

// const transporter = nodemailer.createTransport({
//   service: "gmail",
//   host: process.env.MAIL_HOST,
//   port: 587,
//   secure: false,
//   auth: {
//     user: process.env.EMAIL_USER,
//     pass: process.env.EMAIL_PASS, // Gmail App Password
//   },
// });

// const sendEmail = async ({ to, subject, text, html }) => {
//   try {
//     const info = await transporter.sendMail({
//       from: `"VenCome" <${process.env.EMAIL_USER}>`,
//       to,
//       subject,
//       text,
//       html,
//     });

//     console.log("Email sent:", info.messageId);
//   } catch (err) {
//     console.error("Error sending email:", err);
//     throw err; // IMPORTANT: bubble up errors
//   }
// };

// module.exports = sendEmail;

// // const nodemailer = require("nodemailer");

// // (async (to, subject, text) => {
// //   // creates a test account
// //   const testAccount = await nodemailer.createTestAccount();
// //   console.log(testAccount);
// //   // testAccount contains: { user, pass, smtp: { host, port, secure }, web }
// //   const transporter = nodemailer.createTransport({
// //     host: testAccount.smtp.host,
// //     port: testAccount.smtp.port,
// //     secure: testAccount.smtp.secure,
// //     auth: {
// //       user: testAccount.user,
// //       pass: testAccount.pass,
// //     },
// //   });

// //   const info = await transporter.sendMail({
// //     from: process.env.EMAIL_USER,
// //     to,
// //     subject,
// //     text,
// //   });

// //   console.log("Preview URL: %s", nodemailer.getTestMessageUrl(info));
// // })();

const sgMail = require("@sendgrid/mail");
const dotenv = require("dotenv");

dotenv.config({ path: "./config.env" });

sgMail.setApiKey(process.env.SENDGRID_API_KEY);

// Best-effort write to the Communications-tab log. Never allowed to break
// the actual send — required lazily so this file has no load-order
// dependency on the Mongoose connection being open yet.
const logEmail = async ({ to, subject, text, html, status, errorMessage, category }) => {
  try {
    const EmailLog = require("../models/EmailLog");
    const User = require("../models/User");
    const toUser = await User.findOne({ email: to }).select("_id");
    await EmailLog.create({
      to,
      toUser: toUser?._id || null,
      subject,
      text,
      html,
      status,
      errorMessage: errorMessage || "",
      ...(category && { category }),
    });
  } catch (logErr) {
    console.error("EmailLog write failed:", logErr.message);
  }
};

// category: "transactional" (default), "reminder" or "broadcast" -- for the
// admin Communications log filters.
// logHtml: what the Communications log keeps instead of `html`, for emails
// carrying something staff must not see (a password reset link or code).
const sendEmail = async ({ to, subject, text, html, logHtml, attachments = [], category }) => {
  try {
    const msg = {
      to,
      from: {
        email: process.env.SENDGRID_FROM_EMAIL,
        name: "VenCome",
      },
      subject,
      text,
      html,
      // Links must go straight to vencome.com. SendGrid's click tracking
      // rewrites them to a tracking subdomain with no valid certificate, which
      // browsers flag as not secure.
      trackingSettings: { clickTracking: { enable: false, enableText: false } },
    };

    if (attachments.length > 0) {
      msg.attachments = attachments.map((att) => ({
        content: att.content.toString("base64"),
        filename: att.filename,
        type: att.contentType || "application/pdf",
        disposition: "attachment",
      }));
    }

    await sgMail.send(msg);
    logEmail({ to, subject, text, html: logHtml || html, status: "sent", category });
  } catch (err) {
    console.error("Error sending email:", err.response?.body || err.message);
    logEmail({ to, subject, text, html: logHtml || html, status: "failed", errorMessage: err.message, category });
    throw err; // bubble up errors (important for APIs)
  }
};

module.exports = sendEmail;
