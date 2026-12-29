export default class Theme {
    constructor(manager, data) {
        this.manager = manager;
        this.id = data.dirName;
        this.dirName = data.dirName; // Store dirName for theme editing
        this.setConfigValues(data);
        // Admin-approved uploaded themes may ship with an absolute URL
        // (host integrations serving from a writable uploads directory).
        // In that case use the URL verbatim. Otherwise, if the server already
        // emitted the URL with BASE_PATH (post #1802 / #1804) we must NOT
        // prepend manager.symfonyURL again or the browser asks for
        // "/{base}/{base}/...style.css" and 404s. The legacy symfonyURL prefix
        // still applies to any URL that does not already start with it.
        this.path = /^(?:data:|blob:|https?:)\/\//i.test(data.url)
            ? `${data.url.replace(/\/$/, '')}/`
            : manager.symfonyURL && data.url.startsWith(manager.symfonyURL)
              ? `${data.url.replace(/\/$/, '')}/`
              : `${manager.symfonyURL}${data.url}/`;
        this.valid = data.valid;
    }

    templatePageContainerClass = 'page-content-template-container';
    templatePageClass = 'page-content-template';

    /**
     * config.xml params
     */
    configParams = [
        'name',
        'author',
        'authorUrl',
        'description',
        'license',
        'licenseUrl',
        'title',
        'version',
        'type',
        'templatePage',
        'templateIdevice',
        'textColor',
        'linkColor',
        'cssFiles',
        'downloadable',
        'icons',
    ];

    /**
     * config.xml translatable params
     */
    configParamsTranslatables = ['title'];

    /**
     * Default values of config.xml params
     */
    default = {
        name: '',
        author: '',
        authorUrl: '',
        description: '',
        license: '',
        licenseUrl: '',
        title: 'Unknown',
        version: '1.0',
        templatePage: '',
        templateIdevice: '',
        textColor: '',
        linkColor: '',
        cssFiles: [],
        type: eXeLearning.config.themeBaseType,
        icons: {},
    };

    /**
     * Set values of config.xml
     *
     * @param {Array} data
     */
    setConfigValues(data) {
        this.configParams.forEach((key) => {
            let value = data[key];
            let defaultValue =
                this.default[key] !== undefined ? this.default[key] : null;
            let v = value !== undefined && value !== null ? value : defaultValue;
            if (this.isTranslatable(key) && v) {
                v = _(v, this.id);
            }
            this[key] = v;
        });
    }

    /**
     *
     * @param {*} param
     * @returns
     */
    isTranslatable(param) {
        return this.configParamsTranslatables.includes(param);
    }

    /**
     * Check if theme is valid
     *
     * @returns {boolean}
     */
    isValid() {
        return this.id != null;
    }

    /**
     *
     */
    async select(isSync = false) {
        // Add class prev theme
        document.querySelectorAll('head .theme-style').forEach((styleLink) => {
            styleLink.classList.add('prev-theme-style');
        });
        // Load css theme
        await this.loadCss();
        // Resolve icon blob URLs for user themes
        if (this.isUserTheme) {
            await this.resolveIconBlobUrls();
        }
        // Reload page
        if (eXeLearning.app.project.structure.nodeSelected) {
            if (
                eXeLearning.app.project.structure.nodeSelected.getAttribute(
                    'nav-id'
                ) != 'root' &&
                isSync == false
            ) {
                await eXeLearning.app.project.idevices.cleanNodeAndLoadPage(
                    true,
                    null
                );
            }
        }
        // Remove prev css theme
        setTimeout(() => {
            this.removePreviousCssLoaded();
        }, 100);
    }

    // The work area and TinyMCE can only share the application's own styles.
    get editorCssPath() {
        return !this.isUserTheme && this.type === 'base' && this.path.endsWith(`/files/perm/themes/base/${this.id}/`)
            ? this.path : null;
    }

    async loadCss() {
        if (!this.editorCssPath) return;
        for (const file of this.cssFiles) {
            await this.loadStyleByInsertingIt(this.getResourceServicePath(this.path + file));
        }
    }

    /**
     *
     */
    removePreviousCssLoaded() {
        document
            .querySelectorAll('head .theme-style.prev-theme-style')
            .forEach((styleLink) => {
                styleLink.remove();
            });
    }

    /**
     *
     */
    getHeaderImgUrl() {
        return this.manager.symfonyURL + this.headerImgUrl;
    }

    /**
     *
     */
    getLogoImgUrl() {
        return this.manager.symfonyURL + this.logoImgUrl;
    }

    /**
     *
     */
    getPageTemplateElement() {
        if (!this.templatePage) return false;
        let nodePageElement = document.createElement('div');
        nodePageElement.classList.add(this.templatePageContainerClass);
        nodePageElement.innerHTML = this.templatePage.replace(
            '{page-content}',
            `<div class='${this.templatePageClass}'></div>`
        );
        return nodePageElement;
    }

    /**
     *
     * @param {*} path
     * @returns {String}
     */
    getResourceServicePath(path) {
        // Site themes and user themes from FILES_DIR are served directly
        // No need to go through the idevices download service
        if (path.includes('/site-files/') || path.includes('/admin-files/') || path.includes('/user-files/')) {
            return path;
        }

        // Static mode: bundled theme files in /files/perm/themes/ are served directly
        if (path.includes('/files/perm/themes/')) {
            return path;
        }

        // Check if endpoint exists (may not exist in static mode)
        const endpoint =
            this.manager.app.api.endpoints.api_idevices_download_file_resources;
        if (!endpoint) {
            return path; // Return as-is if no endpoint available
        }

        let pathServiceResources = endpoint.path;
        let pathSplit = path.split('/files/');
        let pathParam = pathSplit.length == 2 ? pathSplit[1] : path;
        pathParam = '/' + pathParam;
        let pathServiceResourceContentCss = `${pathServiceResources}?resource=${pathParam}`;

        return pathServiceResourceContentCss;
    }

    /**
     * Import a theme style to the page
     *
     * @param {*} path
     * @returns {Node}
     */
    loadStyleDynamically(path, newVersion) {
        let style = document.createElement('link');
        style.classList.add('exe');
        style.classList.add('theme-style');
        style.setAttribute('rel', 'stylesheet');
        style.setAttribute('type', 'text/css');
        if (newVersion) {
            style.href = `${path}?t=${Date.now()}`;
        } else {
            style.href = path;
        }
        document.querySelector('head').append(style);
        return style;
    }

    /**
     * Import a style and inserting it in the page
     *
     * @param {*} path
     */
    async loadStyleByInsertingIt(path) {
        let style = document.createElement('style');
        style.classList.add('exe');
        style.classList.add('theme-style');
        // Get css
        let cssText = await eXeLearning.app.api.func.getText(path);
        // Rewrite relative URLs to absolute, preserving quotes
        // Skip absolute URLs (http:, https:, data:, blob:) and root-relative paths (/)
        cssText = cssText.replace(
            /url\(\s*(['"]?)(?!data:|http:|https:|blob:|\/)([^'")]+)\1\s*\)/g,
            (match, quote, path) => `url(${quote}${this.path}${path}${quote})`
        );
        style.innerHTML = cssText;
        document.querySelector('head').append(style);
        return style;
    }

    /**
     * Resolve icon blob URLs for user themes
     * Converts relative icon paths to blob URLs using theme files from ResourceFetcher
     * @private
     */
    async resolveIconBlobUrls() {
        // Only process user themes with icons that have relative paths
        if (!this.isUserTheme || !this.icons || Object.keys(this.icons).length === 0) {
            return;
        }

        const resourceFetcher = eXeLearning.app.resourceFetcher;
        if (!resourceFetcher) {
            console.warn('[Theme] ResourceFetcher not available for icon resolution');
            return;
        }

        // Get theme files (async to support IndexedDB fallback)
        let themeFiles = resourceFetcher.getUserTheme(this.id);
        if (!themeFiles && resourceFetcher.getUserThemeAsync) {
            themeFiles = await resourceFetcher.getUserThemeAsync(this.id);
        }

        if (!themeFiles) {
            console.warn(`[Theme] Theme files not found for icon resolution: ${this.id}`);
            return;
        }

        // Track blob URLs for cleanup
        if (!this._iconBlobUrls) {
            this._iconBlobUrls = [];
        }

        // Resolve each icon's blob URL
        for (const [iconId, icon] of Object.entries(this.icons)) {
            // Skip if not a proper icon object or already a blob URL
            if (typeof icon !== 'object' || !icon._relativePath) {
                continue;
            }

            // Skip if already resolved to blob URL
            if (icon.value && icon.value.startsWith('blob:')) {
                continue;
            }

            const iconPath = icon._relativePath;
            const iconBlob = themeFiles.get(iconPath);

            if (iconBlob) {
                const blobUrl = URL.createObjectURL(iconBlob);
                icon.value = blobUrl;
                this._iconBlobUrls.push(blobUrl);
            } else {
                console.warn(`[Theme] Icon file not found: ${iconPath}`);
            }
        }
    }

    /**
     * Revoke icon blob URLs to prevent memory leaks
     * Called when theme is deselected
     * @private
     */
    revokeIconBlobUrls() {
        if (this._iconBlobUrls && this._iconBlobUrls.length > 0) {
            for (const blobUrl of this._iconBlobUrls) {
                URL.revokeObjectURL(blobUrl);
            }
            this._iconBlobUrls = [];

            // Reset icon values to relative paths for potential re-selection
            for (const icon of Object.values(this.icons)) {
                if (typeof icon === 'object' && icon._relativePath) {
                    icon.value = icon._relativePath;
                }
            }
        }
    }
}
