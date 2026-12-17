import { AppError } from '../../middleware/error-handler.js';

import { invalidData, validateHospitalData } from './hospitals-schemas.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseCoordinate(value, min, max, fieldName) {
  if (value === undefined) {
    return undefined;
  }

  const parsed = Number(value);

  if (value === '' || !Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new AppError(
      400,
      'INVALID_COORDINATES',
      'الإحداثيات غير صحيحة',
      `${fieldName} is invalid`
    );
  }

  return parsed;
}

export function createHospitalsController({ service }) {
  return {
    validateElderId(req, _res, next) {
      const elderId = req.params.elderId;

      if (!elderId || !UUID_REGEX.test(elderId)) {
        return next(
          new AppError(400, 'INVALID_ELDER_ID', 'معرّف المسن غير صحيح', 'Invalid elder ID')
        );
      }

      return next();
    },

    setElderFromBody(req, _res, next) {
      req.params.elderId = req.body?.user_id ?? req.body?.elder_id;
      next();
    },

    // An elder omitting elder_id/user_id lists their own hospitals; anyone else
    // still names the elder and passes consent.
    setElderFromQuery(req, _res, next) {
      const named = req.query.elder_id ?? req.query.user_id;
      req.params.elderId =
        named === undefined && req.user?.role === 'elder' ? req.user.user_id : named;
      next();
    },

    // Load hospital ownership from the database.
    // Never trust an elder ID supplied by the client for this resource.
    async loadHospital(req, _res, next) {
      try {
        const { hospitalId } = req.params;

        if (!UUID_REGEX.test(hospitalId)) {
          throw new AppError(400, 'INVALID_ID', 'معرّف المستشفى غير صحيح', 'Invalid hospital ID');
        }

        const hospital = await service.getHospitalOwner(hospitalId);

        if (!hospital) {
          throw new AppError(404, 'HOSPITAL_NOT_FOUND', 'المستشفى غير موجود', 'Hospital not found');
        }

        req.hospital = hospital;
        req.params.elderId = hospital.user_id;

        next();
      } catch (error) {
        next(error);
      }
    },

    async listSaved(req, res, next) {
      try {
        const elderId = req.params.elderId;
        const { specialty, q } = req.query;

        const latitude = parseCoordinate(req.query.lat, -90, 90, 'lat');

        const longitude = parseCoordinate(req.query.lng, -180, 180, 'lng');

        if (
          (latitude === undefined && longitude !== undefined) ||
          (latitude !== undefined && longitude === undefined)
        ) {
          throw new AppError(
            400,
            'INVALID_COORDINATES',
            'يجب إرسال lat و lng معًا',
            'Both lat and lng must be provided together'
          );
        }

        if (specialty !== undefined && (typeof specialty !== 'string' || !specialty.trim())) {
          throw invalidData();
        }

        if (q !== undefined && (typeof q !== 'string' || q.trim().length > 150)) {
          throw invalidData();
        }

        const saved_hospitals = await service.listSaved(elderId, {
          specialty,
          q,
          latitude,
          longitude,
        });

        return res.json({ saved_hospitals });
      } catch (error) {
        next(error);
      }
    },

    async create(req, res, next) {
      try {
        const data = { ...req.body };
        validateHospitalData(data);

        const elderId = req.params.elderId;

        const hospital = await service.createHospital(elderId, req.user.user_id, data);

        await service.publishSync(elderId);

        return res.status(201).json({
          message: 'Hospital added successfully',
          hospital,
        });
      } catch (error) {
        next(error);
      }
    },

    async remove(req, res, next) {
      try {
        const elderId = req.hospital.user_id;

        const hospital = await service.deleteHospital(req.params.hospitalId, elderId);

        await service.publishSync(elderId);

        return res.json({
          message: 'Hospital deleted successfully',
          hospital,
        });
      } catch (error) {
        next(error);
      }
    },

    async update(req, res, next) {
      try {
        const data = { ...req.body };
        validateHospitalData(data, { partial: true });

        const elderId = req.hospital.user_id;

        const hospital = await service.updateHospital(req.params.hospitalId, elderId, data);

        await service.publishSync(elderId);

        return res.json({
          message: 'Hospital updated successfully',
          hospital,
        });
      } catch (error) {
        next(error);
      }
    },
  };
}
