// Large native downloads use the exact ZIP_STORED layout in detection_exports.py.
// Read the bounded index and one selected mask at a time, never an entire ZIP.
// This is not a general extractor: no decompression, disk writes or path resolution.
class DetectionArchive {
    static invalid(){
        throw new Error('Unsupported or damaged detection ZIP. Use an original Download All ZIP or select extracted segmentation PNGs in smaller batches.')
    }

    static async view(file, start, length){
        if(start < 0 || start + length > file.size)
            this.invalid()
        const buffer = await file.slice(start, start + length).arrayBuffer()
        if(buffer.byteLength !== length)
            this.invalid()
        return new DataView(buffer)
    }

    static crc_table = Uint32Array.from({length: 256}, (_, value) => {
        for(let i = 0; i < 8; i++)
            value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0)
        return value
    })

    static async read(file, entry){
        const header = await this.view(file, entry.offset, 30 + entry.nameBytes)
        const name = new TextDecoder('utf-8', {fatal:true}).decode(new Uint8Array(header.buffer, 30))
        if(header.getUint32(0, true) !== 0x04034b50 || header.getUint16(6, true) !== entry.flags
            || header.getUint16(8, true) !== 0 || header.getUint32(14, true) !== entry.crc
            || header.getUint32(18, true) !== entry.size || header.getUint32(22, true) !== entry.size
            || header.getUint16(26, true) !== entry.nameBytes || header.getUint16(28, true) !== 0
            || name !== entry.name)
            this.invalid()
        const data = await this.view(file, entry.offset + header.byteLength, entry.size)
        let crc = 0xffffffff
        const bytes = new Uint8Array(data.buffer)
        for(let i = 0; i < bytes.length; i++)
            crc = (crc >>> 8) ^ this.crc_table[(crc ^ bytes[i]) & 255]
        if(((crc ^ 0xffffffff) >>> 0) !== entry.crc)
            this.invalid()
        return bytes
    }

    static async select(file, limit, inputs){
        // No archive comment, split disks, ZIP64 or additional directory records.
        if(file.size > 0xffffffff)
            this.invalid()
        const end = await this.view(file, file.size - 22, 22)
        const count = end.getUint16(10, true)
        const directorySize = end.getUint32(12, true)
        const directoryOffset = end.getUint32(16, true)
        const standardEnd = end.getUint32(0, true) === 0x06054b50 && end.getUint16(20, true) === 0
        if(file.size <= limit && (!standardEnd || count <= 1000))
            return null // Generic ZIPs still go through the existing JSZip limits and crop checks.
        if(!standardEnd || end.getUint32(4, true) !== 0 || end.getUint16(8, true) !== count
            || count < 5 || count > 30002 || (count - 2) % 3 !== 0
            || directorySize > 16 * 1024 * 1024 || directoryOffset + directorySize !== file.size - 22)
            this.invalid()
        const directory = await this.view(file, directoryOffset, directorySize)
        const decoder = new TextDecoder('utf-8', {fatal:true})
        const entries = new Map()
        let position = 0, nextOffset = 0
        for(let index = 0; index < count; index++){
            if(position + 46 > directorySize || directory.getUint32(position, true) !== 0x02014b50)
                this.invalid()
            const flags = directory.getUint16(position + 8, true)
            const crc = directory.getUint32(position + 16, true)
            const size = directory.getUint32(position + 24, true)
            const nameBytes = directory.getUint16(position + 28, true)
            const offset = directory.getUint32(position + 42, true)
            if(size > Math.min(limit, 256 * 1024 * 1024))
                throw new Error('Detection ZIP member exceeds the per-file import limit.')
            if((flags & ~0x800) !== 0 || directory.getUint16(position + 10, true) !== 0
                || directory.getUint32(position + 20, true) !== size || offset !== nextOffset
                || directory.getUint32(position + 30, true) !== 0 || directory.getUint16(position + 34, true) !== 0
                || nameBytes > 512 || position + 46 + nameBytes > directorySize)
                this.invalid()
            const name = decoder.decode(new Uint8Array(directory.buffer, position + 46, nameBytes))
            if(entries.has(name))
                this.invalid()
            entries.set(name, {name, nameBytes, offset, size, crc, flags})
            nextOffset += 30 + nameBytes + size
            position += 46 + nameBytes
        }
        const manifest = entries.get('detection-results-manifest.json')
        if(position !== directorySize || nextOffset !== directoryOffset || !entries.has('statistics.csv')
            || !manifest || manifest.size > 4 * 1024 * 1024)
            this.invalid()
        let document
        try {
            document = JSON.parse(decoder.decode(await this.read(file, manifest)))
        } catch(error) {
            this.invalid()
        }
        const names = document?.image_names
        if(document?.schema !== 1 || !Array.isArray(names) || names.length !== document.processed_image_count
            || names.length * 3 + 2 !== count || new Set(names).size !== names.length)
            this.invalid()

        // Require an exact, complete ordinary export. Never ignore crop metadata,
        // nested ZIPs, extraneous files or a different original with a similar stem.
        const selected = Object.create(null)
        for(const name of names){
            if(typeof name !== 'string' || /[\\/:\u0000-\u001f]/.test(name)
                || !/^.+\.(png|jpe?g|tiff?)$/i.test(name)
                || !entries.has(name + '/statistics.csv') || !entries.has(name + '/' + name + '.skeleton.png'))
                this.invalid()
            const mask = entries.get(name + '/' + name + '.segmentation.png')
            if(!mask)
                this.invalid()
            if(Object.prototype.hasOwnProperty.call(inputs, name)){
                selected[name] = [{
                    name: name + '.segmentation.png',
                    async: async () => new Blob([await this.read(file, mask)], {type:'image/png'}),
                }]
            }
        }
        return selected
    }
}
