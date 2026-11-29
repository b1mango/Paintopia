export class HttpRequestError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string
  ) {
    super(message);
  }
}

export const serviceErrors = {
  INTERNAL_ERROR: "服务暂时无法处理请求，请稍后重试。",
  PROVIDER_UNAVAILABLE: "暂时没有可用的图像渠道，请稍后重试或联系管理员。",
  IMAGE_GENERATION_FAILED: "未能保存生成图片，请稍后重试。",
  TEXT_PROVIDER_FAILED: "文字处理渠道暂不可用，请稍后重试。",
  QUOTA_INSUFFICIENT: "额度不足，请补充额度后重试。",
  IMAGE_SETTLEMENT_FAILED: "图片已保存，但本站结算失败，本次不计费；请在我的资产查看。"
} as const;

type ServiceErrorCode = keyof typeof serviceErrors;

export class ServiceRequestError extends HttpRequestError {
  constructor(statusCode: number, public readonly code: ServiceErrorCode) {
    super(statusCode, serviceErrors[code]);
  }
}

export function serviceError(code: ServiceErrorCode, requestId: string) {
  return { code, error: serviceErrors[code], requestId };
}

export function generationFailure(params: Record<string, unknown>, requestId: string) {
  const code = params.errorCode;
  return serviceError(typeof code === "string" && Object.hasOwn(serviceErrors, code) ? code as ServiceErrorCode : "IMAGE_GENERATION_FAILED",
    typeof params.requestId === "string" ? params.requestId : requestId);
}

