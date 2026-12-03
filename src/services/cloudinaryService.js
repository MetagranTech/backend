const cloudinary = require('cloudinary').v2;
const fs = require('fs');
const path = require('path');
const streamifier = require('stream');

/**
 * Parse standard CLOUDINARY_URL (e.g. cloudinary://<api_key>:<api_secret>@<cloud_name>)
 */
function parseCloudinaryUrl(url) {
  if (!url || typeof url !== 'string' || !url.startsWith('cloudinary://')) return null;
  try {
    const raw = url.replace('cloudinary://', '');
    const [auth, cloud_name] = raw.split('@');
    if (!auth || !cloud_name) return null;
    const [api_key, api_secret] = auth.split(':');
    return { cloud_name: cloud_name.trim(), api_key: api_key.trim(), api_secret: api_secret.trim() };
  } catch {
    return null;
  }
}

/**
 * Configure Cloudinary with environment variables.
 * Supports BOTH:
 * 1. CLOUDINARY_URL (single connection string: cloudinary://key:secret@cloud_name)
 * 2. Individual variables (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET)
 */
function getCloudinaryConfig() {
  const envUrl = (process.env.CLOUDINARY_URL || '').trim();
  if (envUrl) {
    const parsed = parseCloudinaryUrl(envUrl);
    if (parsed && parsed.cloud_name && parsed.api_key && parsed.api_secret) {
      return {
        cloud_name: parsed.cloud_name,
        api_key: parsed.api_key,
        api_secret: parsed.api_secret,
        secure: true,
      };
    }
  }

  const cloud_name = process.env.CLOUDINARY_CLOUD_NAME || '';
  const api_key = process.env.CLOUDINARY_API_KEY || '';
  const api_secret = process.env.CLOUDINARY_API_SECRET || '';

  return {
    cloud_name: cloud_name.trim(),
    api_key: api_key.trim(),
    api_secret: api_secret.trim(),
    secure: true,
  };
}

function initCloudinary() {
  const config = getCloudinaryConfig();
  cloudinary.config(config);
  return cloudinary;
}

/**
 * Check if Cloudinary credentials are fully configured in the environment
 */
function isCloudinaryConfigured() {
  const config = getCloudinaryConfig();
  return Boolean(
    config.cloud_name &&
    config.api_key &&
    config.api_secret &&
    !config.cloud_name.includes('placeholder') &&
    !config.api_key.includes('placeholder')
  );
}

/**
 * Upload a service or category image buffer to Cloudinary
 * Stored specifically in folder 'homestepin/services'
 *
 * @param {Buffer} buffer - Image file buffer
 * @param {Object} options - Additional upload options (tags, public_id, etc.)
 * @returns {Promise<{ secure_url: string, public_id: string, format: string, width: number, height: number, bytes: number }>}
 */
async function uploadServiceImage(buffer, options = {}) {
  if (!isCloudinaryConfigured()) {
    throw new Error(
      'Cloudinary is not configured. Please set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET in backend/.env'
    );
  }

  initCloudinary();

  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder: 'homestepin/services',
        resource_type: 'image',
        allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
        transformation: [
          { quality: 'auto:good' },
          { fetch_format: 'auto' }
        ],
        ...options,
      },
      (error, result) => {
        if (error) {
          return reject(new Error(`Cloudinary upload failed: ${error.message}`));
        }
        if (!result) {
          return reject(new Error('Cloudinary upload returned empty result'));
        }
        return resolve({
          secure_url: result.secure_url,
          public_id: result.public_id,
          format: result.format,
          width: result.width,
          height: result.height,
          bytes: result.bytes,
        });
      }
    );

    uploadStream.end(buffer);
  });
}

/**
 * Delete a service image from Cloudinary by its public ID
 *
 * @param {string} publicId - Cloudinary public_id (e.g., 'homestepin/services/xyz123')
 * @returns {Promise<{ result: string }>}
 */
async function deleteServiceImage(publicId) {
  if (!publicId) return { result: 'not_found' };

  if (!isCloudinaryConfigured()) {
    console.warn(`[Cloudinary Warning] Cannot delete image "${publicId}": Cloudinary credentials not configured.`);
    return { result: 'skipped_not_configured' };
  }

  initCloudinary();

  try {
    const res = await cloudinary.uploader.destroy(publicId, {
      resource_type: 'image',
      invalidate: true,
    });
    return res;
  } catch (err) {
    console.error(`[Cloudinary Error] Failed to delete image ${publicId}:`, err.message);
    throw new Error(`Failed to delete service image from Cloudinary: ${err.message}`);
  }
}

/**
 * Replace an existing service image:
 * 1. Upload the new image to Cloudinary
 * 2. On success, destroy the old image if oldPublicId exists
 *
 * @param {string|null} oldPublicId - Previous Cloudinary public ID
 * @param {Buffer} newBuffer - New image file buffer
 * @param {Object} options - Additional options
 */
async function replaceServiceImage(oldPublicId, newBuffer, options = {}) {
  const uploadResult = await uploadServiceImage(newBuffer, options);

  if (oldPublicId && oldPublicId !== uploadResult.public_id) {
    try {
      await deleteServiceImage(oldPublicId);
    } catch (err) {
      console.warn(`[Cloudinary Warning] Upload succeeded but failed to delete previous image ${oldPublicId}: ${err.message}`);
    }
  }

  return uploadResult;
}

/**
 * Resolve a local temporary upload URL (/uploads/... or /public/uploads/...) to an absolute path inside backend/.
 */
function resolveLocalUploadPath(proofUrl) {
  if (!proofUrl || typeof proofUrl !== 'string') return null;
  const trimmed = proofUrl.trim();
  const backendRoot = path.resolve(__dirname, '..', '..');
  if (trimmed.startsWith('/public/uploads/')) {
    const rel = trimmed.replace(/^\/+/, '');
    const candidate = path.resolve(backendRoot, rel);
    if (candidate.startsWith(path.resolve(backendRoot, 'public', 'uploads'))) return candidate;
  }
  if (trimmed.startsWith('/uploads/')) {
    const rel = trimmed.replace(/^\/uploads\//, '');
    const publicCandidate = path.resolve(backendRoot, 'public', 'uploads', rel);
    if (publicCandidate.startsWith(path.resolve(backendRoot, 'public', 'uploads')) && fs.existsSync(publicCandidate)) {
      return publicCandidate;
    }
    const uploadsCandidate = path.resolve(backendRoot, 'uploads', rel);
    if (uploadsCandidate.startsWith(path.resolve(backendRoot, 'uploads'))) return uploadsCandidate;
  }
  return null;
}

/**
 * Upload a partner payment proof screenshot to Cloudinary folder 'homestepin/payment-proofs'.
 * Supports: Buffer, data:image/... base64 URI, local /uploads/... temp file, or https:// URL.
 * Throws if Cloudinary is unconfigured or if secure_url / public_id is missing.
 */
async function uploadPaymentProof(source, options = {}) {
  if (!isCloudinaryConfigured()) {
    const err = new Error(
      'Cloudinary is not configured. Payment cannot be confirmed without permanent Cloudinary storage.'
    );
    err.status = 503;
    err.code = 'CLOUDINARY_NOT_CONFIGURED';
    throw err;
  }

  initCloudinary();

  let bufferToUpload = null;
  let remoteSource = null;

  if (Buffer.isBuffer(source)) {
    bufferToUpload = source;
  } else if (typeof source === 'string') {
    const trimmed = source.trim();
    if (!trimmed) {
      const err = new Error('Payment proof screenshot is missing.');
      err.status = 400;
      err.code = 'MISSING_PAYMENT_PROOF';
      throw err;
    }
    const dataMatch = trimmed.match(/^data:image\/[a-zA-Z0-9+.-]+;base64,(.+)$/);
    if (dataMatch) {
      bufferToUpload = Buffer.from(dataMatch[1], 'base64');
    } else if (trimmed.startsWith('/uploads/') || trimmed.startsWith('/public/uploads/')) {
      const localPath = resolveLocalUploadPath(trimmed);
      if (!localPath || !fs.existsSync(localPath)) {
        const err = new Error(`Temporary payment proof file not found: ${trimmed}`);
        err.status = 404;
        err.code = 'TEMP_PROOF_NOT_FOUND';
        throw err;
      }
      bufferToUpload = fs.readFileSync(localPath);
    } else if (/^https?:\/\//i.test(trimmed)) {
      remoteSource = trimmed;
    } else {
      const err = new Error('Unsupported payment proof format for Cloudinary upload.');
      err.status = 400;
      err.code = 'INVALID_PAYMENT_PROOF';
      throw err;
    }
  } else {
    const err = new Error('Invalid payment proof source.');
    err.status = 400;
    err.code = 'INVALID_PAYMENT_PROOF';
    throw err;
  }

  const uploadOpts = {
    folder: 'homestepin/payment-proofs',
    resource_type: 'image',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
    transformation: [{ quality: 'auto:good' }, { fetch_format: 'auto' }],
    ...options,
  };

  let result;
  if (bufferToUpload) {
    result = await new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(uploadOpts, (error, res) => {
        if (error) return reject(new Error(`Cloudinary payment proof upload failed: ${error.message}`));
        return resolve(res);
      });
      uploadStream.end(bufferToUpload);
    });
  } else {
    result = await cloudinary.uploader.upload(remoteSource, uploadOpts);
  }

  if (!result || !result.secure_url || !result.public_id) {
    const err = new Error('Cloudinary upload did not return a valid permanent URL and public_id.');
    err.status = 502;
    err.code = 'CLOUDINARY_INVALID_RESPONSE';
    throw err;
  }

  return {
    secure_url: result.secure_url,
    public_id: result.public_id,
    asset_id: result.asset_id || null,
    folder: result.folder || 'homestepin/payment-proofs',
    resource_type: result.resource_type || 'image',
    format: result.format || null,
    width: result.width || null,
    height: result.height || null,
    bytes: result.bytes || null,
  };
}

/**
 * Safely delete a temporary local screenshot only after permanent Cloudinary storage & DB save succeed.
 */
async function deleteTemporaryProofFile(proofUrl) {
  const localPath = resolveLocalUploadPath(proofUrl);
  if (!localPath) {
    return { deleted: false, reason: 'not_local_temp_file' };
  }
  try {
    if (fs.existsSync(localPath)) {
      fs.unlinkSync(localPath);
      return { deleted: true, path: localPath };
    }
    return { deleted: false, reason: 'already_removed' };
  } catch (err) {
    return { deleted: false, reason: 'cleanup_failed', error: err.message };
  }
}

/**
 * Permanently delete a confirmed payment proof asset from Cloudinary.
 * Enforces that publicId belongs to the dedicated homestepin/payment-proofs/ folder.
 */
async function deletePaymentProof(publicId, resourceType = 'image') {
  if (!isCloudinaryConfigured()) {
    const err = new Error('Cloudinary is not configured.');
    err.status = 503;
    err.code = 'CLOUDINARY_NOT_CONFIGURED';
    throw err;
  }
  const cleanId = String(publicId || '').trim();
  if (!cleanId || !cleanId.startsWith('homestepin/payment-proofs/')) {
    const err = new Error('Invalid Cloudinary public ID for payment proof deletion.');
    err.status = 400;
    err.code = 'INVALID_PAYMENT_PROOF_PUBLIC_ID';
    throw err;
  }

  initCloudinary();
  const res = await cloudinary.uploader.destroy(cleanId, {
    resource_type: resourceType || 'image',
    invalidate: true,
  });
  const outcome = res && res.result;
  if (outcome !== 'ok' && outcome !== 'not found') {
    const err = new Error(`Cloudinary deletion failed with result: ${outcome || 'unknown'}`);
    err.status = 502;
    err.code = 'CLOUDINARY_DELETE_FAILED';
    throw err;
  }
  return {
    deleted: true,
    cloudinaryResult: outcome,
    alreadyAbsent: outcome === 'not found',
  };
}

/**
 * Upload an Admin UPI QR code image to Cloudinary folder 'homestepin/upi-qr'.
 * Supports Buffer, data:image/... base64 URI, or https:// URL.
 */
async function uploadAdminUpiQr(source, options = {}) {
  return uploadPaymentProof(source, {
    folder: 'homestepin/upi-qr',
    public_id: `admin_upi_qr_${Date.now()}`,
    ...options,
  });
}

/**
 * Safely delete a previous Admin UPI QR code image from Cloudinary.
 * Only deletes assets inside the dedicated homestepin/upi-qr/ folder.
 */
async function deleteAdminUpiQr(publicId) {
  if (!isCloudinaryConfigured()) return { deleted: false, reason: 'not_configured' };
  const cleanId = String(publicId || '').trim();
  if (!cleanId || !cleanId.startsWith('homestepin/upi-qr/')) {
    return { deleted: false, reason: 'invalid_public_id' };
  }
  initCloudinary();
  const res = await cloudinary.uploader.destroy(cleanId, { resource_type: 'image', invalidate: true });
  return { deleted: res?.result === 'ok' || res?.result === 'not found', result: res?.result };
}

module.exports = {
  cloudinary,
  isCloudinaryConfigured,
  uploadServiceImage,
  deleteServiceImage,
  replaceServiceImage,
  uploadPaymentProof,
  deletePaymentProof,
  uploadAdminUpiQr,
  deleteAdminUpiQr,
  deleteTemporaryProofFile,
  resolveLocalUploadPath,
};

