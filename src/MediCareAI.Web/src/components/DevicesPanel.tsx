import { useState, type FormEvent } from 'react';
import type { DeviceInfo, DeviceRegistrationResponse } from '../types/api';

interface DevicesPanelProps {
  devices: DeviceInfo[];
  selectedDeviceId: string | null;
  canManageDevices: boolean;
  busyAction: string | null;
  error: string | null;
  onSelectDevice: (deviceId: string) => void;
  onRegisterDevice: (deviceId: string) => Promise<DeviceRegistrationResponse | null>;
  onRevokeDevice: (deviceId: string) => Promise<void>;
}

const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function DevicesPanel({
  devices,
  selectedDeviceId,
  canManageDevices,
  busyAction,
  error,
  onSelectDevice,
  onRegisterDevice,
  onRevokeDevice,
}: DevicesPanelProps) {
  const [newDeviceId, setNewDeviceId] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [oneTimeRegistration, setOneTimeRegistration] =
    useState<DeviceRegistrationResponse | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);

  async function handleRegister(event: FormEvent) {
    event.preventDefault();
    const trimmed = newDeviceId.trim();
    if (!DEVICE_ID_PATTERN.test(trimmed)) {
      setValidationError('معرف الجهاز يجب أن يكون 1–64 حرفًا إنجليزيًا أو رقمًا أو (- أو _).');
      return;
    }
    setValidationError(null);
    const created = await onRegisterDevice(trimmed);
    if (created) {
      setOneTimeRegistration(created);
      setNewDeviceId('');
    }
  }

  async function handleConfirmRevoke(deviceId: string) {
    await onRevokeDevice(deviceId);
    setConfirmRevokeId(null);
  }

  return (
    <section className="card" aria-labelledby="devices-heading">
      <div className="card-header">
        <div>
          <h2 id="devices-heading">الأجهزة والاتصال</h2>
          <p className="muted-text">
            ملاحظة: حالة «مفعّل» تعبّر عن صلاحية تسجيل الجهاز في الخادم فقط، ولا تعني اتصالًا فعليًا
            مباشرًا عبر الشبكة.
          </p>
        </div>
        <span className="pill pill-neutral">{devices.length} / 32 جهازًا</span>
      </div>

      {canManageDevices ? (
        <form className="inline-form" onSubmit={handleRegister} noValidate>
          <label className="sr-only" htmlFor="new-device-id">
            معرف جهاز المحاكاة الجديد
          </label>
          <input
            id="new-device-id"
            type="text"
            dir="ltr"
            placeholder="esp32-sim-01"
            value={newDeviceId}
            onChange={(e) => setNewDeviceId(e.target.value)}
            disabled={busyAction !== null}
            maxLength={64}
          />
          <button type="submit" className="btn btn-primary" disabled={busyAction !== null}>
            {busyAction === 'register-device' ? 'جارٍ التسجيل...' : 'تسجيل جهاز محاكاة'}
          </button>
        </form>
      ) : (
        <div className="alert alert-info" role="status">
          تسجيل الأجهزة وإلغاء الوصول محصور بصلاحية المسؤول (Admin) فقط؛ يمكنك اختيار جهاز لمتابعة
          جلساته وقراءاته والمحادثة.
        </div>
      )}

      {validationError ? (
        <div className="alert alert-warn" role="alert">
          {validationError}
        </div>
      ) : null}

      {error ? (
        <div className="alert alert-danger" role="alert">
          {error}
        </div>
      ) : null}

      {oneTimeRegistration ? (
        <div className="alert alert-info" role="status">
          <div className="alert-row">
            <div>
              <strong>تم تسجيل الجهاز {oneTimeRegistration.deviceId} بنجاح.</strong>
              <p className="muted-text">
                يُعرض مفتاح الجهاز لمرة واحدة فقط ولا يُخزّن في المتصفح. انسخه الآن لمحاكي HTTP أو
                MQTT ثم أغلِق التنبيه:
              </p>
              <code className="one-time-key" dir="ltr">
                {oneTimeRegistration.deviceKey}
              </code>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setOneTimeRegistration(null)}
            >
              إخفاء المفتاح
            </button>
          </div>
        </div>
      ) : null}

      {devices.length === 0 ? (
        <div className="empty-state">
          لا توجد أجهزة مسجلة بعد. سجّل جهاز محاكاة جديدًا لبدء جلسة فحص.
        </div>
      ) : (
        <ul className="device-list">
          {devices.map((device) => {
            const isSelected = device.deviceId === selectedDeviceId;
            const isConfirming = confirmRevokeId === device.deviceId;
            return (
              <li
                key={device.deviceId}
                className={`device-item ${isSelected ? 'device-item-selected' : ''}`}
              >
                <button
                  type="button"
                  className="device-select-btn"
                  onClick={() => onSelectDevice(device.deviceId)}
                  aria-pressed={isSelected}
                >
                  <span className="device-id" dir="ltr">
                    {device.deviceId}
                  </span>
                  <span className={`pill ${device.active ? 'pill-ok' : 'pill-neutral'}`}>
                    {device.active ? 'مفعّل (تسجيل صالح)' : 'ملغى'}
                  </span>
                </button>

                {canManageDevices && device.active ? (
                  isConfirming ? (
                    <div className="confirm-inline">
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() => handleConfirmRevoke(device.deviceId)}
                        disabled={busyAction !== null}
                      >
                        تأكيد الإلغاء
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setConfirmRevokeId(null)}
                        disabled={busyAction !== null}
                      >
                        تراجع
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-outline-danger btn-sm"
                      onClick={() => setConfirmRevokeId(device.deviceId)}
                      disabled={busyAction !== null}
                    >
                      إلغاء الوصول
                    </button>
                  )
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
