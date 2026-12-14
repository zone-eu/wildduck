'use strict';

function withLegacyContentType(stream, gridfs, bucketName) {
    // The MongoDB 7 stream inserts the file record after writing its chunks and before emitting
    // finish. Use a collection handle scoped to this stream so the first insert includes the
    // top-level MIME type that 1.55.x reads. Remove once no 1.55.x readers remain.
    const files = gridfs.collection(`${bucketName}.files`);
    const insertOne = files.insertOne.bind(files);
    files.insertOne = (file, options) => {
        if (file.metadata && file.metadata.contentType) {
            file.contentType = file.metadata.contentType;
        }
        return insertOne(file, options);
    };
    stream.files = files;
    return stream;
}

module.exports = withLegacyContentType;
