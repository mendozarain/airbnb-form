import { jest } from "@jest/globals";
import { StorageService } from "./storage.service.js";

describe("StorageService (GCS)", () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.GCS_BUCKET = "cozy-d714-uploads";
  });
  afterEach(() => {
    process.env = { ...env };
  });

  function withMockSigner() {
    const service = new StorageService();
    const getSignedUrl = jest.fn<() => Promise<[string]>>().mockResolvedValue(["https://storage.googleapis.com/cozy-d714-uploads/signed"]);
    const fileFn = jest.fn(() => ({ getSignedUrl }));
    (service as unknown as { storage: unknown }).storage = { bucket: () => ({ file: fileFn }) };
    return { service, fileFn, getSignedUrl };
  }

  it("signs PUT URLs with contentType and lowercase x-goog-meta headers", async () => {
    const { service, fileFn, getSignedUrl } = withMockSigner();
    const url = await service.presignPut("ids/invite-1/file.jpg", {
      contentType: "image/jpeg",
      contentLength: 2048,
      metadata: { originalName: "file.jpg", deleteAfter: "2026-11-01T00:00:00.000Z" }
    });
    expect(url).toBe("https://storage.googleapis.com/cozy-d714-uploads/signed");
    expect(fileFn).toHaveBeenCalledWith("ids/invite-1/file.jpg");
    expect(getSignedUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        version: "v4",
        action: "write",
        contentType: "image/jpeg",
        extensionHeaders: {
          "x-goog-meta-originalname": "file.jpg",
          "x-goog-meta-deleteafter": "2026-11-01T00:00:00.000Z"
        }
      })
    );
    expect(
      service.presignPutHeaders({
        contentType: "image/jpeg",
        metadata: { originalName: "file.jpg" }
      })
    ).toEqual({
      "Content-Type": "image/jpeg",
      "x-goog-meta-originalname": "file.jpg"
    });
  });

  it("rejects keys that escape the bucket prefix", async () => {
    const { service } = withMockSigner();
    await expect(service.presignGet("ids/../secrets", { filename: "a.png" })).rejects.toThrow("Invalid storage key");
  });

  it("forces a safe download name on signed GET URLs", async () => {
    const { service, getSignedUrl } = withMockSigner();
    await service.presignGet("ids/i/a.png", { filename: "a\"b\r\n.png", contentType: "image/png" });
    expect(getSignedUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        version: "v4",
        action: "read",
        responseType: "image/png",
        responseDisposition: 'inline; filename="a_b__.png"'
      })
    );
  });
});
