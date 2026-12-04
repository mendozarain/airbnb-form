import { Controller, Get, Head, NotFoundException, Param, Res } from "@nestjs/common";
import { AllowAnonymous } from "@thallesp/nestjs-better-auth";
import type { Response } from "express";
import { StorageService } from "../storage/storage.service.js";
import { PassImageService } from "./pass-image.service.js";

@Controller("api/entrance-pass")
export class PassImageController {
  constructor(
    private readonly links: PassImageService,
    private readonly storage: StorageService
  ) {}

  @Head(":token")
  @AllowAnonymous()
  async head(@Param("token") token: string, @Res() response: Response) {
    const storageKey = this.verifyOrThrow(token);
    const meta = await this.storage.head(storageKey);
    if (!meta) throw new NotFoundException("Entrance pass not found");

    this.setImageHeaders(response, meta.size);
    response.status(200).end();
  }

  @Get(":token")
  @AllowAnonymous()
  async image(@Param("token") token: string, @Res() response: Response) {
    const storageKey = this.verifyOrThrow(token);
    const bytes = await this.storage.getBytes(storageKey);
    if (!bytes) throw new NotFoundException("Entrance pass not found");

    this.setImageHeaders(response, bytes.length);
    response.status(200).send(bytes);
  }

  private verifyOrThrow(token: string) {
    try {
      return this.links.verifyToken(token);
    } catch {
      throw new NotFoundException("Entrance pass not found");
    }
  }

  private setImageHeaders(response: Response, contentLength: number) {
    response.setHeader("Content-Type", "image/png");
    response.setHeader("Content-Length", String(contentLength));
    response.setHeader("Content-Disposition", 'inline; filename="matina-enclaves-entrance-pass.png"');
    response.setHeader("Cache-Control", "private, max-age=86400");
    response.setHeader("X-Content-Type-Options", "nosniff");
  }
}
